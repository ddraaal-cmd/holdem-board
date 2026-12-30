-- ============================================================================
-- Step 3-5.8: Friendly Room Return-to-Waiting-Lobby Flow & Clean Game Reset
--             1) `public.return_friendly_room_to_waiting(p_room_id)`
--             2) `public.leave_finished_friendly_room(p_room_id)`
--             3) Broaden `trg_cleanup_finished_room_cards` to clean any stale
--                decks/cards/settlements on ALL `<> 'playing' -> 'playing'` starts
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Safety-Net Trigger: Purge Stale Hand Data on Every Fresh Game Start
--    (Covers both `waiting -> playing` after lobby return AND `finished -> playing`)
-- ----------------------------------------------------------------------------

create or replace function private.cleanup_finished_room_cards()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status <> 'playing' and new.status = 'playing' and new.game_mode = 'online' then
    delete from public.hand_decks where room_id = new.id;
    delete from public.player_hole_cards where room_id = new.id;
    delete from public.hand_settlements where room_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_cleanup_finished_room_cards on public.rooms;
create trigger trg_cleanup_finished_room_cards
  after update of status on public.rooms
  for each row
  when (old.status <> 'playing' and new.status = 'playing')
  execute function private.cleanup_finished_room_cards();

-- ----------------------------------------------------------------------------
-- 2. Friendly Result Screen Exit RPC (`public.leave_finished_friendly_room`)
--    - Marks leaving human `has_left = true` while preserving finished standings
--      for other friends still viewing the result screen / share card
--    - Immediately delegates host authority if the host leaves first
-- ----------------------------------------------------------------------------

create or replace function public.leave_finished_friendly_room(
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
  v_next_host_uid uuid;
  v_remaining_humans integer := 0;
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

  -- Strictly finished friendly online rooms ONLY (never modifies ranked match history)
  if v_room.status <> 'finished' or v_room.game_mode <> 'online' or v_room.is_ranked = true then
    return jsonb_build_object('left', true, 'mode', 'noop');
  end if;

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
    and is_bot = false
  for update;

  if not found then
    return jsonb_build_object('left', true, 'mode', 'not_member');
  end if;

  update public.players
  set
    has_left = true,
    is_sitting_out = true
  where id = v_player.id;

  select count(*)
  into v_remaining_humans
  from public.players
  where room_id = p_room_id
    and is_bot = false
    and user_id is not null
    and has_left = false;

  if v_room.host_user_id = v_uid and v_remaining_humans > 0 then
    select p.user_id
    into v_next_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.has_left = false
    order by p.seat_index asc
    limit 1;

    if v_next_host_uid is not null then
      update public.rooms
      set
        host_user_id = v_next_host_uid,
        updated_at = now()
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'finished_host_transferred',
        'host_user_id', v_next_host_uid,
        'remaining_humans', v_remaining_humans
      );
    end if;
  end if;

  return jsonb_build_object(
    'left', true,
    'mode', case when v_remaining_humans = 0 then 'finished_room_empty' else 'finished_left' end,
    'remaining_humans', v_remaining_humans
  );
end;
$$;

revoke all on function public.leave_finished_friendly_room(uuid) from public, anon;
grant execute on function public.leave_finished_friendly_room(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Return Finished Friendly Room to Waiting Lobby RPC
--    (`public.return_friendly_room_to_waiting`)
--    - Strictly private friendly online rooms (`game_mode = 'online' AND is_ranked = false`)
--    - Preserves room ID, room code, remaining human members, and invited AI bots
--    - Removes humans who explicitly left (`has_left = true`), delegates host if host left
--    - Resets all game/hand/pot/community_cards/awards/player stacks cleanly to waiting state
--    - Purges all previous game hand_decks / player_hole_cards / hand_settlements / stats
--    - Idempotent when multiple friends click [대기실로 돌아가기] simultaneously
-- ----------------------------------------------------------------------------

create or replace function public.return_friendly_room_to_waiting(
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
  v_caller public.players%rowtype;
  v_next_host_uid uuid;
  v_next_host_nick text;
  v_host_transferred boolean := false;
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

  if v_room.game_mode <> 'online' or v_room.is_ranked = true then
    raise exception 'FRIENDLY_ONLY';
  end if;

  select * into v_caller
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
    and is_bot = false
  for update;

  if not found then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  -- Idempotent: another friend already returned this room to waiting lobby
  if v_room.status = 'waiting' then
    return jsonb_build_object(
      'ok', true,
      'already_waiting', true,
      'room_id', p_room_id,
      'host_user_id', v_room.host_user_id
    );
  end if;

  if v_room.status <> 'finished' then
    raise exception 'ROOM_NOT_FINISHED';
  end if;

  -- Purge all previous-game hand history, decks, cards, settlements & ephemeral stats
  delete from public.hand_decks where room_id = p_room_id;
  delete from public.player_hole_cards where room_id = p_room_id;
  delete from public.hand_settlements where room_id = p_room_id;
  delete from public.room_match_stats where room_id = p_room_id;
  delete from public.hand_action_events where room_id = p_room_id;

  -- Remove other human players who explicitly left before returning to waiting lobby
  delete from public.players
  where room_id = p_room_id
    and is_bot = false
    and has_left = true
    and user_id <> v_uid;

  -- Ensure host_user_id belongs to a present remaining human (delegate if original host left)
  if exists (
    select 1
    from public.players
    where room_id = p_room_id
      and is_bot = false
      and user_id = v_room.host_user_id
  ) then
    v_next_host_uid := v_room.host_user_id;
  else
    select p.user_id, p.nickname
    into v_next_host_uid, v_next_host_nick
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
    order by p.seat_index asc
    limit 1;

    v_host_transferred := true;
  end if;

  -- Reset all staying participants (existing humans + invited AI bots) to fresh waiting defaults
  update public.players
  set
    chips = 1000,
    hand_start_chips = 1000,
    current_bet = 0,
    total_hand_bet = 0,
    is_folded = false,
    is_all_in = false,
    has_acted = false,
    is_eliminated = false,
    finish_rank = null,
    consecutive_timeouts = 0,
    is_sitting_out = false,
    has_left = false,
    lp_before = null,
    lp_delta = null,
    lp_after = null,
    newly_unlocked_badges = '{}'::text[],
    earned_god_eye_ticket = false,
    god_eye_ticket_capped = false
  where room_id = p_room_id;

  -- Reset room to waiting state (preserving room code, game_mode, timer settings)
  update public.rooms
  set
    host_user_id = v_next_host_uid,
    status = 'waiting',
    hand_number = 0,
    street = 'preflop',
    pot = 0,
    current_bet = 0,
    min_raise = 10,
    dealer_seat = 0,
    current_turn_seat = null,
    last_aggressor_seat = null,
    community_cards = '{}'::text[],
    turn_deadline_at = null,
    solo_active_hands = 0,
    finish_reason = null,
    street_raise_count = 0,
    all_in_before_river = false,
    session_awards = null,
    last_action_text = case
      when v_host_transferred and v_next_host_nick is not null
        then '대기실로 복귀했습니다 · ' || v_next_host_nick || '님이 새 방장이 되었습니다.'
      else v_caller.nickname || '님이 대기실로 복귀했습니다.'
    end,
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'ok', true,
    'already_waiting', false,
    'room_id', p_room_id,
    'host_user_id', v_next_host_uid,
    'host_transferred', v_host_transferred
  );
end;
$$;

revoke all on function public.return_friendly_room_to_waiting(uuid) from public, anon;
grant execute on function public.return_friendly_room_to_waiting(uuid) to authenticated;
