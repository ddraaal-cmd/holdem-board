-- ============================================================================
-- Step 3-1 TKO Patch: Forfeit Victory (기권승 / 전원 비활성 즉시 종료)
--   1) players.has_left, rooms.solo_active_hands, rooms.finish_reason 컬럼 추가
--   2) 공통 TKO 판정 헬퍼 check_and_finalize_forfeit_victory(p_room_id uuid)
--   3) leave_online_room / settle_online_hand / auto_start_next_hand /
--      handle_turn_timeout / toggle_sit_out / commit_game_state 연동
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (Step 3-1 보완 패치 적용 이후 실행; 중복 실행해도 안전합니다.)
-- (player_profiles 및 settle_online_hand의 Zero-Trust 잠금은 그대로 유지됩니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions (players.has_left, rooms.solo_active_hands / finish_reason)
-- ----------------------------------------------------------------------------

alter table public.players
  add column if not exists has_left boolean not null default false;

alter table public.rooms
  add column if not exists solo_active_hands integer not null default 0
  check (solo_active_hands >= 0);

alter table public.rooms
  add column if not exists finish_reason text null
  check (
    finish_reason is null
    or finish_reason in ('normal', 'forfeit_leave', 'forfeit_afk', 'all_inactive')
  );

-- ----------------------------------------------------------------------------
-- 2. Common TKO / Forfeit Victory Helper:
--    public.check_and_finalize_forfeit_victory(p_room_id uuid)
--    - Runs under FOR UPDATE lock on public.rooms (online + playing ONLY)
--    - Case A: 1 active survivor & all other survivors has_left = true -> immediate 'forfeit_leave'
--    - Case B: 1 active survivor & all other survivors sitting out & solo_active_hands >= 3 -> 'forfeit_afk'
--    - Case C: 0 active survivors -> immediate 'all_inactive'
--    - Anti-abuse ranking: sole active survivor ALWAYS takes 1st place regardless of chip stack;
--      remaining non-eliminated inactive/left players rank 2nd, 3rd... by chips DESC, seat_index ASC.
-- ----------------------------------------------------------------------------

create or replace function public.check_and_finalize_forfeit_victory(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.jwt() ->> 'role', current_setting('request.jwt.claim.role', true), '');
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_survivor_count integer;
  v_active_count integer;
  v_all_others_left boolean;
  v_all_others_inactive boolean;
  v_finish_reason text := null;
  v_winner public.players%rowtype;
  v_runner record;
  v_rank integer;
  v_summary_text text;
begin
  -- Allow service_role (from settle_online_hand) OR authenticated room member
  if v_jwt_role <> 'service_role' then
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
  end if;

  -- Lock room row FOR UPDATE (re-entrant if caller already holds the lock)
  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    return jsonb_build_object('finished', false, 'reason', 'ROOM_NOT_FOUND');
  end if;

  -- Strictly online playing rooms ONLY (complete offline isolation)
  if v_room.game_mode <> 'online' or v_room.status <> 'playing' then
    return jsonb_build_object('finished', false, 'reason', 'NOT_ACTIVE_ONLINE_GAME');
  end if;

  -- Count non-eliminated survivors (chips > 0 OR actively committed in current hand)
  select
    count(*),
    count(*) filter (where is_sitting_out = false and has_left = false),
    coalesce(bool_and(has_left = true) filter (where is_sitting_out = true or has_left = true), false),
    coalesce(bool_and(is_sitting_out = true or has_left = true) filter (where is_sitting_out = true or has_left = true), false)
  into
    v_survivor_count,
    v_active_count,
    v_all_others_left,
    v_all_others_inactive
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and (chips > 0 or total_hand_bet > 0 or is_all_in = true);

  if v_survivor_count <= 1 then
    return jsonb_build_object('finished', false, 'reason', 'SINGLE_OR_NO_SURVIVOR');
  end if;

  -- 2+ active survivors -> reset solo_active_hands counter and keep playing
  if v_active_count >= 2 then
    if v_room.solo_active_hands <> 0 then
      update public.rooms
      set
        solo_active_hands = 0,
        updated_at = now()
      where id = p_room_id;
    end if;

    return jsonb_build_object(
      'finished', false,
      'reason', 'MULTIPLE_ACTIVE_SURVIVORS',
      'active_count', v_active_count
    );
  end if;

  -- Evaluate TKO finish conditions
  if v_active_count = 1 and v_all_others_left then
    v_finish_reason := 'forfeit_leave';
  elsif v_active_count = 1 and v_all_others_inactive and v_room.solo_active_hands >= 3 then
    v_finish_reason := 'forfeit_afk';
  elsif v_active_count = 0 then
    v_finish_reason := 'all_inactive';
  else
    return jsonb_build_object(
      'finished', false,
      'reason', 'AWAITING_AFK_THRESHOLD',
      'active_count', v_active_count,
      'solo_active_hands', v_room.solo_active_hands
    );
  end if;

  if v_finish_reason in ('forfeit_leave', 'forfeit_afk') then
    -- Anti-abuse rule: sole remaining active survivor ALWAYS takes 1st place regardless of chip count
    select * into v_winner
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
      and is_sitting_out = false
      and has_left = false
    order by seat_index asc
    limit 1
    for update;

    -- Remaining non-eliminated inactive/left survivors take 2nd, 3rd... by chips DESC, seat_index ASC
    v_rank := 2;
    for v_runner in
      select id
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
        and id <> v_winner.id
      order by chips desc, seat_index asc
    loop
      update public.players
      set
        is_eliminated = true,
        is_folded = true,
        is_all_in = false,
        current_bet = 0,
        total_hand_bet = 0,
        finish_rank = v_rank
      where id = v_runner.id;

      v_rank := v_rank + 1;
    end loop;

    -- Award any live pot from aborted hand to the forfeit winner (zero-sum preserved) & set 1st place
    update public.players
    set
      chips = chips + greatest(coalesce(v_room.pot, 0), 0),
      current_bet = 0,
      total_hand_bet = 0,
      is_folded = false,
      is_all_in = false,
      is_eliminated = false,
      finish_rank = 1
    where id = v_winner.id;

    v_summary_text := v_winner.nickname || case
      when v_finish_reason = 'forfeit_leave' then ' 기권승! (상대 이탈)'
      else ' 기권승! (상대 자리비움)'
    end;

    update public.rooms
    set
      host_user_id = v_winner.user_id,
      status = 'finished',
      street = 'showdown',
      pot = 0,
      current_bet = 0,
      current_turn_seat = null,
      turn_deadline_at = null,
      finish_reason = v_finish_reason,
      last_action_text = v_summary_text,
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'finished', true,
      'finish_reason', v_finish_reason,
      'winner_user_id', v_winner.user_id
    );
  else
    -- Case C: 0 active survivors -> return any live hand bets to owners, rank all by chips DESC, seat_index ASC
    update public.players
    set
      chips = chips + total_hand_bet,
      current_bet = 0,
      total_hand_bet = 0
    where room_id = p_room_id
      and is_eliminated = false;

    v_rank := 1;
    for v_runner in
      select id
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and chips > 0
      order by chips desc, seat_index asc
    loop
      if v_rank = 1 then
        update public.players
        set
          is_eliminated = false,
          is_folded = false,
          is_all_in = false,
          finish_rank = 1
        where id = v_runner.id;
      else
        update public.players
        set
          is_eliminated = true,
          is_folded = true,
          is_all_in = false,
          finish_rank = v_rank
        where id = v_runner.id;
      end if;

      v_rank := v_rank + 1;
    end loop;

    update public.rooms
    set
      status = 'finished',
      street = 'showdown',
      pot = 0,
      current_bet = 0,
      current_turn_seat = null,
      turn_deadline_at = null,
      finish_reason = 'all_inactive',
      last_action_text = '전원 자리비움/이탈로 게임이 종료되었습니다.',
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'finished', true,
      'finish_reason', 'all_inactive'
    );
  end if;
end;
$$;

revoke all on function public.check_and_finalize_forfeit_victory(uuid) from public, anon;
grant execute on function public.check_and_finalize_forfeit_victory(uuid) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Update commit_game_state:
--    - Resets has_left, solo_active_hands, finish_reason on fresh game start/restart
--    - Resets solo_active_hands = 0 if 2+ active survivors remain in online mode
--    - Invokes check_and_finalize_forfeit_victory on online next-hand transition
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
  v_active_count integer := 0;
  v_next_solo_hands integer;
  v_next_finish_reason text;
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

  v_next_solo_hands := v_room.solo_active_hands;
  v_next_finish_reason := v_room.finish_reason;

  -- Fresh game start/restart: reset AFK/Sit-Out/Leave/TKO counters for everyone
  if v_room.status <> 'playing' and v_next_status = 'playing' then
    update public.players
    set
      consecutive_timeouts = 0,
      is_sitting_out = false,
      has_left = false
    where room_id = p_room_id;
    v_next_solo_hands := 0;
    v_next_finish_reason := null;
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

  if v_room.game_mode = 'online' and v_next_status = 'playing' then
    select count(*)
    into v_active_count
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and (p.chips > 0 or p.total_hand_bet > 0 or p.is_all_in = true)
      and p.is_sitting_out = false
      and p.has_left = false;

    if v_active_count >= 2 then
      v_next_solo_hands := 0;
    end if;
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
    solo_active_hands = v_next_solo_hands,
    finish_reason = v_next_finish_reason,
    version = v_new_version,
    updated_at = pg_catalog.now()
  where id = p_room_id;

  -- Safety check on manual online next-hand transitions (never runs in offline mode)
  if v_room.game_mode = 'online'
    and v_room.status = 'playing'
    and v_next_status = 'playing'
    and v_next_hand_number > v_room.hand_number then
    perform public.check_and_finalize_forfeit_victory(p_room_id);
  end if;

  return v_new_version;
end;
$$;

grant execute on function public.commit_game_state(uuid, integer, jsonb, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Update settle_online_hand (service_role ONLY — Zero-Trust lock preserved!):
--    - Sets finish_reason = 'normal' on regular elimination victory
--    - On continuing hand: resets solo_active_hands = 0 if 2+ active survivors;
--      increments solo_active_hands += 1 if 1 active survivor & all others sitting out,
--      then calls check_and_finalize_forfeit_victory(p_room_id) (triggers TKO at >= 3!)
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
  v_active_count integer;
  v_next_solo_hands integer;
  v_elim record;
  v_idx integer := 0;
  v_prev_start_chips integer := null;
  v_prev_rank integer := null;
  v_assigned_rank integer;
  v_next_status text;
  v_next_finish_reason text;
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
    v_next_finish_reason := 'normal';
    v_next_solo_hands := 0;
  else
    v_next_status := 'playing';
    v_next_finish_reason := null;

    select count(*)
    into v_active_count
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0
      and is_sitting_out = false
      and has_left = false;

    if v_active_count >= 2 then
      v_next_solo_hands := 0;
    elsif v_active_count = 1 then
      v_next_solo_hands := v_room.solo_active_hands + 1;
    else
      v_next_solo_hands := v_room.solo_active_hands;
    end if;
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
    solo_active_hands = v_next_solo_hands,
    finish_reason = v_next_finish_reason,
    last_action_text = coalesce(nullif(p_result_json->>'summaryText', ''), last_action_text),
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  -- Check immediate TKO victory when game would otherwise continue (forfeit_leave / 3-hand forfeit_afk / all_inactive)
  if v_next_status = 'playing' then
    perform public.check_and_finalize_forfeit_victory(p_room_id);
  end if;

  return p_result_json;
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- ----------------------------------------------------------------------------
-- 5. Update handle_turn_timeout(p_room_id uuid):
--    - Calls check_and_finalize_forfeit_victory right after Sit-Out transition
--      (immediately finishes Case C all_inactive; resets solo_active_hands if 2+ active)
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
  v_tko jsonb;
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

  if not v_has_room_timer and not v_actor.is_sitting_out then
    return jsonb_build_object('acted', false, 'reason', 'TIMER_DISABLED');
  end if;

  -- Confirmed Sit-Out players ALWAYS auto-fold (never auto-check win)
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

  -- Check immediate TKO (e.g. Case C all_inactive when last active player sits out; resets solo_active_hands if 2+ active)
  v_tko := public.check_and_finalize_forfeit_victory(p_room_id);
  if coalesce((v_tko->>'finished')::boolean, false) then
    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'forfeit_finished', true,
      'forfeit', v_tko
    );
  end if;

  -- Auto-transfer host if current host is sitting out or eliminated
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

  -- 1. Remaining non-folded contenders check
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

  -- 2. Next pending actor in current street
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

  -- 3. Current betting round complete -> showdown/runout or next street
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
-- 6. Update toggle_sit_out(p_room_id uuid, p_sit_out boolean):
--    - Returning (false): clears has_left = false too, resets solo_active_hands = 0
--      when 2+ active survivors are present, claims host if current host is inactive
--    - Sitting out (true): transfers host and runs TKO check (handles Case C all_inactive)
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
  v_active_count integer := 0;
  v_next_solo_hands integer;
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
    has_left = case when v_target_sit_out = false then false else has_left end,
    consecutive_timeouts = case when v_target_sit_out = false then 0 else consecutive_timeouts end
  where id = v_player.id
  returning * into v_player;

  v_host_user_id := v_room.host_user_id;

  if v_target_sit_out = false and v_player.is_eliminated = false then
    select (p.is_sitting_out or p.is_eliminated)
    into v_host_inactive
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_room.host_user_id;

    if not found or coalesce(v_host_inactive, true) then
      v_host_user_id := v_player.user_id;
    end if;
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

  select count(*)
  into v_active_count
  from public.players p
  where p.room_id = p_room_id
    and p.is_eliminated = false
    and (p.chips > 0 or p.total_hand_bet > 0 or p.is_all_in = true)
    and p.is_sitting_out = false
    and p.has_left = false;

  v_next_solo_hands := case when v_active_count >= 2 then 0 else v_room.solo_active_hands end;

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_next_deadline := v_room.turn_deadline_at;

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
    solo_active_hands = v_next_solo_hands,
    updated_at = now()
  where id = p_room_id;

  if v_room.status = 'playing' and v_target_sit_out = true then
    perform public.check_and_finalize_forfeit_victory(p_room_id);
  end if;

  return v_player;
end;
$$;

revoke all on function public.toggle_sit_out(uuid, boolean) from public, anon;
grant execute on function public.toggle_sit_out(uuid, boolean) to authenticated;

-- ----------------------------------------------------------------------------
-- 7. Update auto_start_next_hand(p_room_id uuid, p_expected_hand_number integer):
--    - Resets solo_active_hands = 0 if 2+ active survivors; checks TKO before dealing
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
  v_tko jsonb;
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

  -- Verify TKO condition (also resets solo_active_hands = 0 if 2+ active) before dealing a new hand
  v_tko := public.check_and_finalize_forfeit_victory(p_room_id);
  if coalesce((v_tko->>'finished')::boolean, false) then
    return jsonb_build_object(
      'started', false,
      'reason', 'FORFEIT_FINISHED',
      'forfeit', v_tko
    );
  end if;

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

  update public.players
  set
    hand_start_chips = chips,
    current_bet = 0,
    total_hand_bet = 0,
    is_folded = is_eliminated,
    is_all_in = false,
    has_acted = false
  where room_id = p_room_id;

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
-- 8. Update leave_online_room(p_room_id uuid):
--    - On online playing leave: sets is_sitting_out = true AND has_left = true,
--      immediately executes check_and_finalize_forfeit_victory(p_room_id) so
--      heads-up / solo-active opponent departure ends by instant TKO!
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
  v_tko jsonb;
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

  -- Branch B: Offline playing or finished -> do NOT run online Sit-Out/forfeit logic
  if v_room.status <> 'playing' or v_room.game_mode <> 'online' then
    return jsonb_build_object('left', true, 'mode', 'noop');
  end if;

  -- Branch C: Online Playing -> mark Sit-Out + explicit has_left = true
  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_host_user_id := v_room.host_user_id;

  update public.players
  set
    is_sitting_out = true,
    has_left = true
  where id = v_player.id;

  -- Immediate TKO check (heads-up / sole active survivor -> ends immediately as 'forfeit_leave' or 'all_inactive')
  v_tko := public.check_and_finalize_forfeit_victory(p_room_id);
  if coalesce((v_tko->>'finished')::boolean, false) then
    return jsonb_build_object(
      'left', true,
      'mode', 'playing_forfeit_finished',
      'forfeit', v_tko
    );
  end if;

  -- Game continues (2+ active survivors or AFK countdown in progress): transfer host if needed
  if v_room.host_user_id = v_uid then
    select p.user_id
    into v_next_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.has_left = false
      and p.user_id <> v_uid
    order by p.seat_index asc
    limit 1;

    if v_next_host_uid is not null then
      v_host_user_id := v_next_host_uid;
    end if;
  end if;

  -- If leaving player is currently on turn, immediately auto-fold & advance turn/street/showdown
  if v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index
    and v_player.is_eliminated = false
    and v_player.is_folded = false
    and v_player.is_all_in = false then

    v_action_text := v_player.nickname || ' 퇴장 자동 폴드 (이탈)';

    update public.players
    set
      is_sitting_out = true,
      has_left = true,
      is_folded = true,
      has_acted = true
    where id = v_player.id;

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

  update public.rooms
  set
    host_user_id = v_host_user_id,
    last_action_text = case
      when v_host_user_id <> v_room.host_user_id
        then v_player.nickname || '님 퇴장 (이탈 · 방장 위임)'
      else v_player.nickname || '님 퇴장 (이탈)'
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
