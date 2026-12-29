-- ============================================================================
-- Step 3-1 Patch: Edge-Case Hardening
--   1) Sit-Out confirmed players ALWAYS auto-fold (never auto-check win)
--   2) Host auto-transfer on Sit-Out / Leave / Return + 5s auto next hand RPC
--   3) Clean Waiting/Playing Leave RPC (leave_online_room)
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (Step 3-1 기본 마이그레이션 적용 이후 실행; 중복 실행해도 안전합니다.)
-- (player_profiles 및 settle_online_hand의 Zero-Trust 잠금은 그대로 유지됩니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Update commit_game_state:
--    - Preserves offline isolation (turn_deadline_at always NULL in offline mode)
--    - Sets 2s grace deadline whenever next actor in online mode is sitting out
--      (even in untimed online rooms so a departed player never freezes the table)
--    - Sets full turn_timer_seconds deadline for active players in timed online rooms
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

  -- Server-controlled turn deadline calculation (online mode ONLY)
  if v_room.game_mode = 'online'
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
    elsif v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0 then
      v_next_deadline := pg_catalog.now() + pg_catalog.make_interval(secs => v_room.turn_timer_seconds);
    else
      v_next_deadline := null;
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
-- 2. Update handle_turn_timeout(p_room_id uuid):
--    - Normal timeout (is_sitting_out = false): auto-check if possible else auto-fold;
--      2 consecutive timeouts -> is_sitting_out = true
--    - Already Sit-Out (is_sitting_out = true, 2s grace expired):
--      ALWAYS auto-fold (even if check is available) unless already all-in!
--    - Auto-transfers host_user_id if current host becomes sitting out
--    - Transitions cleanly to showdown (turn_deadline_at = NULL) for Edge settle-hand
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
  v_host_user_id uuid;
  v_replacement_host_uid uuid;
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
  v_has_room_timer boolean;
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

  if v_room.game_mode <> 'online' then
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

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);

  -- In untimed online rooms, only already sitting-out players (e.g. left mid-game) auto-fold
  if not v_has_room_timer and not v_actor.is_sitting_out then
    return jsonb_build_object('acted', false, 'reason', 'TIMER_DISABLED');
  end if;

  -- Rule 1: Confirmed Sit-Out players ALWAYS auto-fold (never auto-check win)
  if v_actor.is_sitting_out then
    v_can_check := false;
    v_action := 'fold';
    v_new_timeouts := v_actor.consecutive_timeouts;
    v_new_sitting_out := true;
    v_action_text := v_actor.nickname || ' 자리 비움 자동 폴드';
  else
    v_can_check := (v_actor.current_bet >= v_room.current_bet);
    v_action := case when v_can_check then 'check' else 'fold' end;
    v_new_timeouts := v_actor.consecutive_timeouts + 1;
    v_new_sitting_out := (v_new_timeouts >= 2);
    v_action_text := v_actor.nickname || ' 시간 초과 자동 ' || case when v_can_check then '체크' else '폴드' end
      || case when v_new_sitting_out then ' (자리 비움)' else '' end;
  end if;

  update public.players
  set
    is_folded = case when v_action = 'fold' then true else is_folded end,
    has_acted = true,
    consecutive_timeouts = v_new_timeouts,
    is_sitting_out = v_new_sitting_out
  where id = v_actor.id;

  -- Rule 2A: Auto-transfer host if current host is sitting out or eliminated
  v_host_user_id := v_room.host_user_id;
  if (v_new_sitting_out and v_actor.user_id = v_room.host_user_id)
    or exists (
      select 1
      from public.players p
      where p.room_id = p_room_id
        and p.user_id = v_room.host_user_id
        and (p.is_sitting_out = true or p.is_eliminated = true)
    ) then
    select p.user_id
    into v_replacement_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.user_id <> v_room.host_user_id
    order by p.seat_index asc
    limit 1;

    if v_replacement_host_uid is not null then
      v_host_user_id := v_replacement_host_uid;
    end if;
  end if;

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
      host_user_id = v_host_user_id,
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
      'entered_showdown', true,
      'host_user_id', v_host_user_id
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
    elsif v_has_room_timer then
      v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
    else
      v_next_deadline := null;
    end if;

    update public.rooms
    set
      host_user_id = v_host_user_id,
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
      'next_turn_seat', v_next_actor.seat_index,
      'host_user_id', v_host_user_id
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
      host_user_id = v_host_user_id,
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
      'entered_showdown', true,
      'host_user_id', v_host_user_id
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
  elsif v_has_room_timer then
    v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
  else
    v_next_deadline := null;
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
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
    'next_turn_seat', v_next_actor.seat_index,
    'host_user_id', v_host_user_id
  );
end;
$$;

revoke all on function public.handle_turn_timeout(uuid) from public, anon;
grant execute on function public.handle_turn_timeout(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Update toggle_sit_out(p_room_id uuid, p_sit_out boolean):
--    - If returning player (p_sit_out = false) is not eliminated and current host
--      is sitting out or eliminated, automatically transfers host_user_id to them
--    - If current host sets p_sit_out = true, transfers host to lowest-seat active player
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
  v_target_sit_out boolean := coalesce(p_sit_out, false);
  v_host_user_id uuid;
  v_host_inactive boolean := false;
  v_replacement_host_uid uuid;
  v_has_room_timer boolean;
  v_next_deadline timestamptz;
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

  if v_room.game_mode <> 'online' then
    raise exception 'NOT_ONLINE_MODE';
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
    is_sitting_out = v_target_sit_out,
    consecutive_timeouts = case when v_target_sit_out = false then 0 else consecutive_timeouts end
  where id = v_player.id
  returning * into v_player;

  v_host_user_id := v_room.host_user_id;

  -- Returning to active play: claim host if current host is sitting out or eliminated
  if v_target_sit_out = false and v_player.is_eliminated = false then
    select (p.is_sitting_out or p.is_eliminated)
    into v_host_inactive
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_room.host_user_id;

    if not found or coalesce(v_host_inactive, true) then
      v_host_user_id := v_player.user_id;
    end if;
  -- Voluntarily sitting out as host: transfer host to lowest-seat active player
  elsif v_target_sit_out = true and v_player.user_id = v_room.host_user_id then
    select p.user_id
    into v_replacement_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.user_id <> v_player.user_id
    order by p.seat_index asc
    limit 1;

    if v_replacement_host_uid is not null then
      v_host_user_id := v_replacement_host_uid;
    end if;
  end if;

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_next_deadline := v_room.turn_deadline_at;

  -- If toggling on own active turn in playing online room, update deadline immediately
  if v_room.status = 'playing'
    and v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index then
    if v_player.is_sitting_out then
      v_next_deadline := least(
        coalesce(v_room.turn_deadline_at, now() + interval '2 seconds'),
        now() + interval '2 seconds'
      );
    elsif v_has_room_timer then
      v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
    else
      v_next_deadline := null;
    end if;
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
    turn_deadline_at = v_next_deadline,
    updated_at = now()
  where id = p_room_id;

  return v_player;
end;
$$;

revoke all on function public.toggle_sit_out(uuid, boolean) from public, anon;
grant execute on function public.toggle_sit_out(uuid, boolean) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Auto Start Next Hand RPC (Timed Online Rooms ONLY — 5s Countdown):
--    auto_start_next_hand(p_room_id uuid, p_expected_hand_number integer)
--    - FOR UPDATE + exact p_expected_hand_number idempotency guard
--    - 8-hand blind-up schedule + exact Heads-Up (BTN=SB) reversal
--    - Atomically invokes deal_online_hand(p_room_id) in the same transaction
-- ----------------------------------------------------------------------------

create or replace function public.auto_start_next_hand(
  p_room_id uuid,
  p_expected_hand_number integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_settled_at timestamptz;
  v_survivor_count integer;
  v_next_hand_number integer;
  v_next_dealer_seat integer;
  v_sb_seat integer;
  v_bb_seat integer;
  v_blind_sbs integer[] := array[5, 10, 20, 40, 50, 100];
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_level_idx integer;
  v_sb integer;
  v_bb integer;
  v_sb_player public.players%rowtype;
  v_bb_player public.players%rowtype;
  v_sb_posted integer := 0;
  v_bb_posted integer := 0;
  v_pot integer := 0;
  v_current_bet integer := 0;
  v_actionable_count integer;
  v_needs_call boolean;
  v_next_street text;
  v_first_actor public.players%rowtype;
  v_first_turn_seat integer := null;
  v_next_deadline timestamptz := null;
  v_host_user_id uuid;
  v_replacement_host_uid uuid;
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

  -- Lock room row to prevent duplicate concurrent next-hand triggers
  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  if v_room.game_mode <> 'online' or v_room.turn_timer_seconds is null or v_room.turn_timer_seconds <= 0 then
    return jsonb_build_object('started', false, 'reason', 'TIMER_DISABLED');
  end if;

  if v_room.status <> 'playing' then
    return jsonb_build_object('started', false, 'reason', 'NOT_PLAYING');
  end if;

  if v_room.hand_number <> p_expected_hand_number then
    return jsonb_build_object(
      'started', false,
      'reason', 'ALREADY_ADVANCED',
      'current_hand_number', v_room.hand_number
    );
  end if;

  if v_room.street <> 'showdown' or v_room.pot <> 0 then
    return jsonb_build_object('started', false, 'reason', 'HAND_NOT_SETTLED');
  end if;

  select created_at
  into v_settled_at
  from public.hand_settlements
  where room_id = p_room_id
    and hand_number = p_expected_hand_number;

  if not found then
    return jsonb_build_object('started', false, 'reason', 'SETTLEMENT_MISSING');
  end if;

  -- Guard against premature auto-start from fast client clocks (4.5s server-side floor for 5s countdown)
  if now() < v_settled_at + interval '4500 milliseconds' then
    return jsonb_build_object(
      'started', false,
      'reason', 'COOLDOWN_ACTIVE',
      'server_now', now(),
      'ready_at', v_settled_at + interval '5 seconds'
    );
  end if;

  select count(*)
  into v_survivor_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and chips > 0;

  if v_survivor_count < 2 then
    return jsonb_build_object('started', false, 'reason', 'NOT_ENOUGH_SURVIVORS');
  end if;

  -- Transfer host if current host is eliminated or sitting out
  v_host_user_id := v_room.host_user_id;
  if exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_room.host_user_id
      and (p.is_eliminated = true or p.is_sitting_out = true)
  ) then
    select p.user_id
    into v_replacement_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.user_id <> v_room.host_user_id
    order by p.seat_index asc
    limit 1;

    if v_replacement_host_uid is not null then
      v_host_user_id := v_replacement_host_uid;
    end if;
  end if;

  -- Rotate dealer button clockwise to next surviving player
  select seat_index
  into v_next_dealer_seat
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and chips > 0
  order by
    case when seat_index > v_room.dealer_seat then 0 else 1 end asc,
    seat_index asc
  limit 1;

  v_next_hand_number := v_room.hand_number + 1;
  v_level_idx := least(((greatest(v_next_hand_number, 1) - 1) / 8) + 1, array_length(v_blind_sbs, 1));
  v_sb := v_blind_sbs[v_level_idx];
  v_bb := v_blind_bbs[v_level_idx];

  -- Reset per-hand fields and snapshot hand_start_chips BEFORE blinds (preserve is_sitting_out!)
  update public.players
  set
    hand_start_chips = chips,
    current_bet = 0,
    total_hand_bet = 0,
    is_folded = is_eliminated,
    is_all_in = false,
    has_acted = false
  where room_id = p_room_id;

  -- Compute SB & BB seats (Heads-Up: BTN = SB; 3+: clockwise after BTN)
  if v_survivor_count = 2 then
    v_sb_seat := v_next_dealer_seat;
    select seat_index
    into v_bb_seat
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0
      and seat_index <> v_next_dealer_seat
    order by seat_index asc
    limit 1;
  else
    select seat_index
    into v_sb_seat
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0
    order by
      case when seat_index > v_next_dealer_seat then 0 else 1 end asc,
      seat_index asc
    limit 1;

    select seat_index
    into v_bb_seat
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0
    order by
      case when seat_index > v_sb_seat then 0 else 1 end asc,
      seat_index asc
    limit 1;
  end if;

  -- Post SB (Sit-Out players still pay blinds to prevent stalling)
  select * into v_sb_player
  from public.players
  where room_id = p_room_id
    and seat_index = v_sb_seat
  for update;

  if found then
    v_sb_posted := least(v_sb_player.chips, v_sb);
    update public.players
    set
      chips = chips - v_sb_posted,
      current_bet = v_sb_posted,
      total_hand_bet = v_sb_posted,
      is_all_in = (chips - v_sb_posted = 0)
    where id = v_sb_player.id
    returning * into v_sb_player;
    v_pot := v_pot + v_sb_posted;
  end if;

  -- Post BB
  select * into v_bb_player
  from public.players
  where room_id = p_room_id
    and seat_index = v_bb_seat
  for update;

  if found then
    v_bb_posted := least(v_bb_player.chips, v_bb);
    update public.players
    set
      chips = chips - v_bb_posted,
      current_bet = v_bb_posted,
      total_hand_bet = v_bb_posted,
      is_all_in = (chips - v_bb_posted = 0)
    where id = v_bb_player.id
    returning * into v_bb_player;
    v_pot := v_pot + v_bb_posted;
  end if;

  v_current_bet := greatest(v_sb_posted, v_bb_posted);

  -- Determine first preflop actor (exact match with setupNewHand)
  select count(*)
  into v_actionable_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false
    and is_all_in = false;

  select exists (
    select 1
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false
      and is_all_in = false
      and current_bet < v_current_bet
  ) into v_needs_call;

  if v_actionable_count = 0 or (v_actionable_count = 1 and not v_needs_call) then
    v_next_street := 'showdown';
    v_first_turn_seat := null;
    v_next_deadline := null;
  else
    v_next_street := 'preflop';

    if v_survivor_count = 2 then
      -- Heads-Up preflop: BTN/SB acts first if not all-in, else BB
      if v_sb_player.id is not null and not v_sb_player.is_all_in then
        v_first_actor := v_sb_player;
      elsif v_bb_player.id is not null and not v_bb_player.is_all_in then
        v_first_actor := v_bb_player;
      else
        select * into v_first_actor
        from public.players
        where room_id = p_room_id
          and is_eliminated = false
          and is_folded = false
          and is_all_in = false
        order by seat_index asc
        limit 1;
      end if;
    else
      -- 3+ players preflop: first actionable clockwise after BB (UTG)
      select * into v_first_actor
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and is_folded = false
        and is_all_in = false
      order by
        case when seat_index > coalesce(v_bb_seat, v_next_dealer_seat) then 0 else 1 end asc,
        seat_index asc
      limit 1;
    end if;

    v_first_turn_seat := v_first_actor.seat_index;

    if v_first_actor.is_sitting_out then
      v_next_deadline := now() + interval '2 seconds';
    else
      v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
    end if;
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
    status = 'playing',
    hand_number = v_next_hand_number,
    street = v_next_street,
    pot = v_pot,
    current_bet = v_current_bet,
    min_raise = v_bb,
    dealer_seat = v_next_dealer_seat,
    current_turn_seat = v_first_turn_seat,
    last_aggressor_seat = v_bb_seat,
    community_cards = '{}'::text[],
    turn_deadline_at = v_next_deadline,
    last_action_text = '핸드 #' || v_next_hand_number || ' 자동 시작 (블라인드 ' || v_sb || '/' || v_bb || ')',
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  -- Atomically shuffle & deal hole cards for the new hand in the same transaction
  perform public.deal_online_hand(p_room_id);

  return jsonb_build_object(
    'started', true,
    'hand_number', v_next_hand_number,
    'street', v_next_street,
    'current_turn_seat', v_first_turn_seat,
    'host_user_id', v_host_user_id
  );
end;
$$;

revoke all on function public.auto_start_next_hand(uuid, integer) from public, anon;
grant execute on function public.auto_start_next_hand(uuid, integer) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Leave Room RPC: leave_online_room(p_room_id uuid)
--    - waiting: deletes player row; transfers host to lowest seat (or deletes room if 0 left)
--    - playing (online ONLY): keeps row, sets is_sitting_out = true, transfers host,
--      and if currently on turn immediately auto-folds & advances turn/street/showdown!
--    - playing (offline) / finished: no-op (complete offline isolation)
-- ----------------------------------------------------------------------------

create or replace function public.leave_online_room(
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
  v_player public.players%rowtype;
  v_remaining_count integer;
  v_next_host_uid uuid;
  v_next_host_nick text;
  v_host_user_id uuid;
  v_has_room_timer boolean;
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

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    return jsonb_build_object('left', true, 'mode', 'room_not_found');
  end if;

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
  for update;

  if not found then
    return jsonb_build_object('left', true, 'mode', 'not_member');
  end if;

  -- Branch A: Waiting Room -> delete player row, transfer host or close empty room
  if v_room.status = 'waiting' then
    delete from public.players
    where id = v_player.id;

    select count(*)
    into v_remaining_count
    from public.players
    where room_id = p_room_id;

    if v_remaining_count = 0 then
      delete from public.rooms
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'waiting_room_closed',
        'room_closed', true
      );
    end if;

    if v_room.host_user_id = v_uid then
      select p.user_id, p.nickname
      into v_next_host_uid, v_next_host_nick
      from public.players p
      where p.room_id = p_room_id
      order by p.seat_index asc
      limit 1;

      update public.rooms
      set
        host_user_id = v_next_host_uid,
        last_action_text = v_player.nickname || '님 퇴장 · ' || v_next_host_nick || '님이 새 방장이 되었습니다.',
        updated_at = now()
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'waiting_host_transferred',
        'host_user_id', v_next_host_uid
      );
    end if;

    update public.rooms
    set
      last_action_text = v_player.nickname || '님이 대기실에서 나갔습니다.',
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object('left', true, 'mode', 'waiting_deleted');
  end if;

  -- Branch B: Offline playing or finished -> do NOT run online Sit-Out/auto-fold logic
  if v_room.status <> 'playing' or v_room.game_mode <> 'online' then
    return jsonb_build_object('left', true, 'mode', 'noop');
  end if;

  -- Branch C: Online Playing -> keep player row, mark Sit-Out, transfer host, auto-fold if on turn
  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_host_user_id := v_room.host_user_id;

  update public.players
  set is_sitting_out = true
  where id = v_player.id;

  if v_room.host_user_id = v_uid then
    select p.user_id
    into v_next_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.user_id <> v_uid
    order by p.seat_index asc
    limit 1;

    if v_next_host_uid is not null then
      v_host_user_id := v_next_host_uid;
    end if;
  end if;

  -- If leaving player is currently the active turn actor, immediately auto-fold & advance state
  if v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index
    and v_player.is_eliminated = false
    and v_player.is_folded = false
    and v_player.is_all_in = false then

    v_action_text := v_player.nickname || ' 퇴장 자동 폴드 (자리 비움)';

    update public.players
    set
      is_sitting_out = true,
      is_folded = true,
      has_acted = true
    where id = v_player.id;

    -- 1. Check remaining non-folded contenders (fold-win -> showdown for Edge settle-hand)
    select count(*)
    into v_contender_count
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false;

    if v_contender_count <= 1 then
      update public.rooms
      set
        host_user_id = v_host_user_id,
        street = 'showdown',
        current_turn_seat = null,
        turn_deadline_at = null,
        last_action_text = v_action_text || ' · 전원 폴드 정산 중...',
        version = version + 1,
        updated_at = now()
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'playing_sit_out_folded',
        'entered_showdown', true,
        'host_user_id', v_host_user_id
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
      case when seat_index > v_player.seat_index then 0 else 1 end asc,
      seat_index asc
    limit 1;

    if found then
      if v_next_actor.is_sitting_out then
        v_next_deadline := now() + interval '2 seconds';
      elsif v_has_room_timer then
        v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
      else
        v_next_deadline := null;
      end if;

      update public.rooms
      set
        host_user_id = v_host_user_id,
        current_turn_seat = v_next_actor.seat_index,
        turn_deadline_at = v_next_deadline,
        last_action_text = v_action_text,
        version = version + 1,
        updated_at = now()
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'playing_sit_out_folded',
        'next_turn_seat', v_next_actor.seat_index,
        'host_user_id', v_host_user_id
      );
    end if;

    -- 3. Current betting round complete -> showdown/all-in runout or next street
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
        host_user_id = v_host_user_id,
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
        'left', true,
        'mode', 'playing_sit_out_folded',
        'entered_showdown', true,
        'host_user_id', v_host_user_id
      );
    end if;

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
    elsif v_has_room_timer then
      v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
    else
      v_next_deadline := null;
    end if;

    update public.rooms
    set
      host_user_id = v_host_user_id,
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

    perform public.deal_community_cards(p_room_id, v_next_street);

    return jsonb_build_object(
      'left', true,
      'mode', 'playing_sit_out_folded',
      'next_street', v_next_street,
      'next_turn_seat', v_next_actor.seat_index,
      'host_user_id', v_host_user_id
    );
  end if;

  -- Leaving player was NOT on active turn: persist Sit-Out & transferred host
  update public.rooms
  set
    host_user_id = v_host_user_id,
    last_action_text = case
      when v_host_user_id <> v_room.host_user_id
        then v_player.nickname || '님 퇴장 (자리 비움 · 방장 위임)'
      else v_player.nickname || '님 퇴장 (자리 비움)'
    end,
    updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'left', true,
    'mode', 'playing_sit_out',
    'host_user_id', v_host_user_id
  );
end;
$$;

revoke all on function public.leave_online_room(uuid) from public, anon;
grant execute on function public.leave_online_room(uuid) to authenticated;
