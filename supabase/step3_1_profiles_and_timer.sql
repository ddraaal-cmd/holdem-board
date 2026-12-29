-- ============================================================================
-- Step 3-1: 1,000 LP Player Profiles + 25s Server Turn Timer & AFK Sit-Out
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (Step 3-0 적용 이후 실행; 중복 실행해도 안전합니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. public.player_profiles (1,000 LP Rank Profile — client writes blocked)
-- ----------------------------------------------------------------------------

create table if not exists public.player_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  nickname text not null check (char_length(trim(nickname)) between 1 and 20),
  lp integer not null default 1000 check (lp >= 0),
  games_played integer not null default 0 check (games_played >= 0),
  first_place_count integer not null default 0 check (first_place_count >= 0),
  top3_count integer not null default 0 check (top3_count >= 0),
  equipped_badge_id text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.player_profiles enable row level security;

-- Authenticated can ONLY SELECT (for table LP badges & leaderboard);
-- Direct INSERT/UPDATE/DELETE are completely blocked to prevent LP tampering.
revoke all on table public.player_profiles from public, anon, authenticated;
grant select on table public.player_profiles to authenticated;
grant select, insert, update, delete on table public.player_profiles to service_role;

drop policy if exists "Authenticated users can view player profiles" on public.player_profiles;
create policy "Authenticated users can view player profiles"
  on public.player_profiles
  for select
  to authenticated
  using (true);

-- Only allowed way for clients to initialize profile (1,000 LP) or update nickname
create or replace function public.ensure_player_profile(
  p_nickname text
)
returns public.player_profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_clean_nick text := left(trim(coalesce(p_nickname, '')), 20);
  v_profile public.player_profiles%rowtype;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  -- If empty nickname passed, return existing profile if present
  if char_length(v_clean_nick) < 1 then
    select * into v_profile
    from public.player_profiles
    where user_id = v_uid;

    if found then
      return v_profile;
    end if;

    raise exception 'INVALID_NICKNAME';
  end if;

  insert into public.player_profiles (user_id, nickname, lp)
  values (v_uid, v_clean_nick, 1000)
  on conflict (user_id) do update
    set
      nickname = excluded.nickname,
      updated_at = now()
  returning * into v_profile;

  return v_profile;
end;
$$;

revoke all on function public.ensure_player_profile(text) from public, anon;
grant execute on function public.ensure_player_profile(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Turn Timer & AFK Sit-Out Columns on public.rooms & public.players
-- ----------------------------------------------------------------------------

alter table public.rooms
  add column if not exists turn_timer_seconds integer null
  check (turn_timer_seconds is null or turn_timer_seconds between 5 and 120);

alter table public.rooms
  add column if not exists turn_deadline_at timestamptz null;

alter table public.players
  add column if not exists consecutive_timeouts integer not null default 0
  check (consecutive_timeouts >= 0);

alter table public.players
  add column if not exists is_sitting_out boolean not null default false;

-- Lightweight server clock endpoint for accurate client countdown synchronization
create or replace function public.get_server_time()
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select pg_catalog.now();
$$;

grant execute on function public.get_server_time() to authenticated, anon;

-- ----------------------------------------------------------------------------
-- 3. Update commit_game_state:
--    - Automatically sets server-side turn_deadline_at (25s normal / 2s Sit-Out)
--    - Resets manual actor's consecutive_timeouts = 0
--    - Clears turn_deadline_at on showdown / waiting / finished / offline mode
-- ----------------------------------------------------------------------------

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
  v_uid uuid := (select auth.uid());
  v_room public.rooms%rowtype;
  v_new_version integer;
  v_next_hand_number integer;
  v_next_status text;
  v_next_street text;
  v_next_turn_seat integer;
  v_next_turn_sitting_out boolean := false;
  v_next_deadline timestamptz := null;
  v_elem jsonb;
begin
  if v_uid is null then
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
  v_next_hand_number := coalesce((p_room_patch->>'hand_number')::integer, v_room.hand_number);
  v_next_status := coalesce(p_room_patch->>'status', v_room.status);
  v_next_street := coalesce(p_room_patch->>'street', v_room.street);
  v_next_turn_seat := case
    when p_room_patch ? 'current_turn_seat' then
      case when p_room_patch->>'current_turn_seat' is null then null else (p_room_patch->>'current_turn_seat')::integer end
    else v_room.current_turn_seat
  end;

  -- Update players first so sit-out state is fresh when computing next turn deadline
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

  -- Fresh game start/restart: reset AFK/Sit-Out counters for everyone in the room
  if v_room.status <> 'playing' and v_next_status = 'playing' then
    update public.players
    set
      consecutive_timeouts = 0,
      is_sitting_out = false
    where room_id = p_room_id;
  -- Manual player action on their own active turn: reset their consecutive_timeouts = 0
  elsif v_room.status = 'playing'
    and v_room.street <> 'showdown'
    and v_room.current_turn_seat is not null then
    update public.players
    set consecutive_timeouts = 0
    where room_id = p_room_id
      and user_id = v_uid
      and seat_index = v_room.current_turn_seat;
  end if;

  -- Server-controlled turn deadline calculation (online mode with timer enabled ONLY)
  if v_room.game_mode = 'online'
    and v_room.turn_timer_seconds is not null
    and v_room.turn_timer_seconds > 0
    and v_next_status = 'playing'
    and v_next_street <> 'showdown'
    and v_next_turn_seat is not null then

    select coalesce(p.is_sitting_out, false)
    into v_next_turn_sitting_out
    from public.players p
    where p.room_id = p_room_id
      and p.seat_index = v_next_turn_seat;

    if v_next_turn_sitting_out then
      v_next_deadline := pg_catalog.now() + interval '2 seconds';
    else
      v_next_deadline := pg_catalog.now() + pg_catalog.make_interval(secs => v_room.turn_timer_seconds);
    end if;
  else
    v_next_deadline := null;
  end if;

  update public.rooms
  set
    status = v_next_status,
    hand_number = v_next_hand_number,
    street = v_next_street,
    pot = coalesce((p_room_patch->>'pot')::integer, pot),
    current_bet = coalesce((p_room_patch->>'current_bet')::integer, current_bet),
    min_raise = coalesce((p_room_patch->>'min_raise')::integer, min_raise),
    dealer_seat = coalesce((p_room_patch->>'dealer_seat')::integer, dealer_seat),
    current_turn_seat = v_next_turn_seat,
    last_aggressor_seat = case
      when p_room_patch ? 'last_aggressor_seat' then
        case when p_room_patch->>'last_aggressor_seat' is null then null else (p_room_patch->>'last_aggressor_seat')::integer end
      else last_aggressor_seat
    end,
    last_action_text = coalesce(p_room_patch->>'last_action_text', last_action_text),
    community_cards = case
      when v_next_hand_number <> v_room.hand_number or v_next_status <> 'playing' then '{}'::text[]
      else community_cards
    end,
    turn_deadline_at = v_next_deadline,
    version = v_new_version,
    updated_at = pg_catalog.now()
  where id = p_room_id;

  return v_new_version;
end;
$$;

grant execute on function public.commit_game_state(uuid, integer, jsonb, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Keep settle_online_hand clearing turn_deadline_at (service_role ONLY!)
-- ----------------------------------------------------------------------------

create or replace function public.settle_online_hand(
  p_room_id uuid,
  p_hand_number integer,
  p_settlement_type text,
  p_total_returns jsonb,
  p_result_json jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.jwt() ->> 'role', current_setting('request.jwt.claim.role', true), '');
  v_room public.rooms%rowtype;
  v_existing_result jsonb;
  v_contender_count integer;
  v_total_contributed integer;
  v_total_return_sum integer := 0;
  v_entry record;
  v_target_uid uuid;
  v_num numeric;
  v_amount integer;
  v_survivor_count integer;
  v_elim record;
  v_idx integer := 0;
  v_prev_start_chips integer := null;
  v_prev_rank integer := null;
  v_assigned_rank integer;
  v_next_status text;
begin
  if v_jwt_role <> 'service_role' then
    raise exception 'SERVICE_ROLE_ONLY';
  end if;

  if p_settlement_type not in ('fold_win', 'showdown') then
    raise exception 'INVALID_SETTLEMENT_TYPE';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  if v_room.game_mode <> 'online' then
    raise exception 'NOT_ONLINE_MODE';
  end if;

  select result_json
  into v_existing_result
  from public.hand_settlements
  where room_id = p_room_id
    and hand_number = p_hand_number;

  if found then
    return v_existing_result;
  end if;

  if v_room.status <> 'playing' or v_room.hand_number <> p_hand_number then
    raise exception 'HAND_MISMATCH';
  end if;

  if v_room.street <> 'showdown' then
    raise exception 'HAND_NOT_READY_FOR_SETTLEMENT';
  end if;

  select count(*)
  into v_contender_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false;

  if p_settlement_type = 'fold_win' then
    if v_contender_count <> 1 then
      raise exception 'INVALID_FOLD_WIN_STATE';
    end if;
  else
    if v_contender_count < 2 then
      raise exception 'INVALID_SHOWDOWN_STATE';
    end if;
    if coalesce(cardinality(v_room.community_cards), 0) <> 5 then
      raise exception 'INCOMPLETE_COMMUNITY_CARDS';
    end if;
  end if;

  if p_total_returns is null or jsonb_typeof(p_total_returns) <> 'object' then
    raise exception 'INVALID_TOTAL_RETURNS';
  end if;

  select coalesce(sum(total_hand_bet), 0)
  into v_total_contributed
  from public.players
  where room_id = p_room_id;

  if v_total_contributed <> v_room.pot then
    raise exception 'POT_CONTRIBUTION_MISMATCH';
  end if;

  for v_entry in select key, value from jsonb_each(p_total_returns)
  loop
    begin
      v_target_uid := v_entry.key::uuid;
    exception when others then
      raise exception 'INVALID_RETURN_PLAYER';
    end;

    if not exists (
      select 1
      from public.players
      where room_id = p_room_id
        and user_id = v_target_uid
    ) then
      raise exception 'INVALID_RETURN_PLAYER';
    end if;

    if jsonb_typeof(v_entry.value) <> 'number' then
      raise exception 'INVALID_RETURN_AMOUNT';
    end if;

    v_num := (v_entry.value#>>'{}')::numeric;
    if v_num < 0 or v_num <> trunc(v_num) then
      raise exception 'INVALID_RETURN_AMOUNT';
    end if;

    v_total_return_sum := v_total_return_sum + v_num::integer;
  end loop;

  if v_total_return_sum <> v_total_contributed then
    raise exception 'ZERO_SUM_VIOLATION';
  end if;

  for v_entry in select key, value from jsonb_each(p_total_returns)
  loop
    v_amount := ((v_entry.value#>>'{}')::numeric)::integer;
    if v_amount > 0 then
      update public.players
      set chips = chips + v_amount
      where room_id = p_room_id
        and user_id = v_entry.key::uuid;
    end if;
  end loop;

  update public.players
  set
    current_bet = 0,
    total_hand_bet = 0
  where room_id = p_room_id;

  select count(*)
  into v_survivor_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and chips > 0;

  for v_elim in
    select id, hand_start_chips
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips = 0
    order by hand_start_chips desc, seat_index asc
  loop
    if v_idx > 0 and v_elim.hand_start_chips = v_prev_start_chips then
      v_assigned_rank := v_prev_rank;
    else
      v_assigned_rank := v_survivor_count + 1 + v_idx;
    end if;

    update public.players
    set
      is_eliminated = true,
      is_folded = true,
      is_all_in = false,
      finish_rank = v_assigned_rank
    where id = v_elim.id;

    v_prev_start_chips := v_elim.hand_start_chips;
    v_prev_rank := v_assigned_rank;
    v_idx := v_idx + 1;
  end loop;

  if v_survivor_count <= 1 then
    update public.players
    set finish_rank = 1
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0;
    v_next_status := 'finished';
  else
    v_next_status := 'playing';
  end if;

  insert into public.hand_settlements (
    room_id,
    hand_number,
    settlement_type,
    result_json
  )
  values (
    p_room_id,
    p_hand_number,
    p_settlement_type,
    p_result_json
  );

  update public.rooms
  set
    status = v_next_status,
    street = 'showdown',
    pot = 0,
    current_bet = 0,
    current_turn_seat = null,
    turn_deadline_at = null,
    last_action_text = coalesce(nullif(p_result_json->>'summaryText', ''), last_action_text),
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  return p_result_json;
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- ----------------------------------------------------------------------------
-- 5. Server Timeout RPC: handle_turn_timeout(p_room_id uuid)
--    - Strictly idempotent via FOR UPDATE + NOW() < turn_deadline_at check
--    - Auto-check if current_bet >= room.current_bet, else auto-fold
--    - Increments consecutive_timeouts -> switches to is_sitting_out at >= 2
--    - Advances turn / street (dealing community cards atomically) / showdown
-- ----------------------------------------------------------------------------

create or replace function public.handle_turn_timeout(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_actor public.players%rowtype;
  v_can_check boolean;
  v_action text;
  v_new_timeouts integer;
  v_new_sitting_out boolean;
  v_action_text text;
  v_contender_count integer;
  v_next_actor public.players%rowtype;
  v_next_deadline timestamptz;
  v_actionable_count integer;
  v_alive_count integer;
  v_next_street text;
  v_street_label text;
  v_bb integer;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if not exists (
    select 1
    from public.players
    where room_id = p_room_id
      and user_id = v_uid
  ) then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  -- Lock room row to eliminate concurrent timeout race conditions
  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  if v_room.game_mode <> 'online' or v_room.turn_timer_seconds is null or v_room.turn_timer_seconds <= 0 then
    return jsonb_build_object('acted', false, 'reason', 'TIMER_DISABLED');
  end if;

  if v_room.status <> 'playing' or v_room.street = 'showdown' or v_room.current_turn_seat is null then
    return jsonb_build_object('acted', false, 'reason', 'NO_ACTIVE_TURN');
  end if;

  -- Idempotency guard: do nothing until server clock actually reaches deadline
  if v_room.turn_deadline_at is null or now() < v_room.turn_deadline_at then
    return jsonb_build_object(
      'acted', false,
      'reason', 'NOT_EXPIRED',
      'server_now', now(),
      'turn_deadline_at', v_room.turn_deadline_at
    );
  end if;

  select * into v_actor
  from public.players
  where room_id = p_room_id
    and seat_index = v_room.current_turn_seat
  for update;

  if not found or v_actor.is_eliminated or v_actor.is_folded or v_actor.is_all_in then
    return jsonb_build_object('acted', false, 'reason', 'INVALID_ACTOR');
  end if;

  -- Determine auto-check vs auto-fold
  v_can_check := (v_actor.current_bet >= v_room.current_bet);
  v_action := case when v_can_check then 'check' else 'fold' end;

  if v_actor.is_sitting_out then
    v_new_timeouts := v_actor.consecutive_timeouts;
    v_new_sitting_out := true;
    v_action_text := v_actor.nickname || ' 자리 비움 자동 ' || case when v_can_check then '체크' else '폴드' end;
  else
    v_new_timeouts := v_actor.consecutive_timeouts + 1;
    v_new_sitting_out := (v_new_timeouts >= 2);
    v_action_text := v_actor.nickname || ' 시간 초과 자동 ' || case when v_can_check then '체크' else '폴드' end
      || case when v_new_sitting_out then ' (자리 비움)' else '' end;
  end if;

  update public.players
  set
    is_folded = case when v_can_check then is_folded else true end,
    has_acted = true,
    consecutive_timeouts = v_new_timeouts,
    is_sitting_out = v_new_sitting_out
  where id = v_actor.id;

  -- 1. Check remaining non-folded contenders (fold-win -> pause at showdown for Edge settle-hand)
  select count(*)
  into v_contender_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false;

  if v_contender_count <= 1 then
    update public.rooms
    set
      street = 'showdown',
      current_turn_seat = null,
      turn_deadline_at = null,
      last_action_text = v_action_text || ' · 전원 폴드 정산 중...',
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'entered_showdown', true
    );
  end if;

  -- 2. Find next pending actor clockwise in current street
  select * into v_next_actor
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false
    and is_all_in = false
    and (has_acted = false or current_bet < v_room.current_bet)
  order by
    case when seat_index > v_actor.seat_index then 0 else 1 end asc,
    seat_index asc
  limit 1;

  if found then
    if v_next_actor.is_sitting_out then
      v_next_deadline := now() + interval '2 seconds';
    else
      v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
    end if;

    update public.rooms
    set
      current_turn_seat = v_next_actor.seat_index,
      turn_deadline_at = v_next_deadline,
      last_action_text = v_action_text,
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'next_turn_seat', v_next_actor.seat_index
    );
  end if;

  -- 3. Current betting round complete -> check if showdown / all-in runout or next street
  select count(*)
  into v_actionable_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false
    and is_all_in = false;

  if v_actionable_count <= 1 or v_room.street = 'river' then
    update public.rooms
    set
      street = 'showdown',
      current_turn_seat = null,
      turn_deadline_at = null,
      last_action_text = v_action_text || case
        when v_room.street <> 'river' and v_actionable_count <= 1 then ' · 올인 런아웃 진행 중...'
        else ' · 쇼다운 카드 공개 중...'
      end,
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'entered_showdown', true
    );
  end if;

  -- Advance street (preflop -> flop -> turn -> river)
  v_next_street := case v_room.street
    when 'preflop' then 'flop'
    when 'flop' then 'turn'
    when 'turn' then 'river'
    else 'showdown'
  end;

  v_street_label := case v_next_street
    when 'flop' then '플랍'
    when 'turn' then '턴'
    when 'river' then '리버'
    else '쇼다운'
  end;

  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

  update public.players
  set
    current_bet = 0,
    has_acted = false
  where room_id = p_room_id;

  -- Determine first postflop actor (Heads-Up: BB acts first; 3+: first actionable clockwise after BTN)
  select count(*)
  into v_alive_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false;

  if v_alive_count = 2 then
    select * into v_next_actor
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false
      and is_all_in = false
    order by
      case when seat_index <> v_room.dealer_seat then 0 else 1 end asc,
      seat_index asc
    limit 1;
  else
    select * into v_next_actor
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false
      and is_all_in = false
    order by
      case when seat_index > v_room.dealer_seat then 0 else 1 end asc,
      seat_index asc
    limit 1;
  end if;

  if v_next_actor.is_sitting_out then
    v_next_deadline := now() + interval '2 seconds';
  else
    v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
  end if;

  update public.rooms
  set
    street = v_next_street,
    current_bet = 0,
    min_raise = v_bb,
    last_aggressor_seat = null,
    current_turn_seat = v_next_actor.seat_index,
    turn_deadline_at = v_next_deadline,
    last_action_text = v_action_text || ' · ' || v_street_label || ' 진행',
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  -- Deal community cards atomically for the newly reached street
  perform public.deal_community_cards(p_room_id, v_next_street);

  return jsonb_build_object(
    'acted', true,
    'action', v_action,
    'actor_user_id', v_actor.user_id,
    'sitting_out', v_new_sitting_out,
    'next_street', v_next_street,
    'next_turn_seat', v_next_actor.seat_index
  );
end;
$$;

revoke all on function public.handle_turn_timeout(uuid) from public, anon;
grant execute on function public.handle_turn_timeout(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 6. Sit-Out Return RPC: toggle_sit_out(p_room_id uuid, p_sit_out boolean)
-- ----------------------------------------------------------------------------

create or replace function public.toggle_sit_out(
  p_room_id uuid,
  p_sit_out boolean
)
returns public.players
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_player public.players%rowtype;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
  for update;

  if not found then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  update public.players
  set
    is_sitting_out = coalesce(p_sit_out, false),
    consecutive_timeouts = case when coalesce(p_sit_out, false) = false then 0 else consecutive_timeouts end
  where id = v_player.id
  returning * into v_player;

  -- If returning on own active turn in timed online room, grant fresh full timer immediately
  if v_room.game_mode = 'online'
    and v_room.turn_timer_seconds is not null
    and v_room.turn_timer_seconds > 0
    and v_room.status = 'playing'
    and v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index then

    if v_player.is_sitting_out then
      update public.rooms
      set
        turn_deadline_at = least(coalesce(turn_deadline_at, now() + interval '2 seconds'), now() + interval '2 seconds'),
        updated_at = now()
      where id = p_room_id;
    else
      update public.rooms
      set
        turn_deadline_at = now() + make_interval(secs => v_room.turn_timer_seconds),
        updated_at = now()
      where id = p_room_id;
    end if;
  else
    update public.rooms
    set updated_at = now()
    where id = p_room_id;
  end if;

  return v_player;
end;
$$;

revoke all on function public.toggle_sit_out(uuid, boolean) from public, anon;
grant execute on function public.toggle_sit_out(uuid, boolean) to authenticated;
