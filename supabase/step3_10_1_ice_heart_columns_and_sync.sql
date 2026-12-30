-- ============================================================================
-- Step 3-10.1: Dedicated Ice Heart Columns on `public.room_match_stats` +
--              Synced `get_my_ice_heart_status`, `settle_online_hand` &
--              `settle_ranked_room_lp` (Zero-Trust RLS Preserved)
--
-- Root Cause Fixed:
--   - `public.room_match_stats` previously defined only `(room_id, player_id,
--     user_id, stats jsonb, updated_at)` without dedicated integer columns for
--     `consecutive_preflop_folds` and `ice_heart_snipe_count`.
--   - This migration adds real `integer NOT NULL DEFAULT 0` columns idempotently,
--     backfills any existing active rows from `stats` JSONB, and wires
--     `get_my_ice_heart_status`, `settle-hand` Edge Function, `settle_online_hand`,
--     and `settle_ranked_room_lp` to read/write the exact same real columns with
--     per-hand idempotency (`last_ice_heart_hand`).
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 함께 실행: `npx supabase functions deploy settle-hand`
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Add Dedicated Ice Heart Columns to `public.room_match_stats` (Idempotent)
-- ----------------------------------------------------------------------------

alter table public.room_match_stats
  add column if not exists consecutive_preflop_folds integer not null default 0,
  add column if not exists ice_heart_snipe_count integer not null default 0,
  add column if not exists last_ice_heart_hand integer not null default 0;

-- Safely backfill any active rows that already stored Ice Heart counters inside `stats` JSONB
update public.room_match_stats
set
  consecutive_preflop_folds = greatest(
    consecutive_preflop_folds,
    coalesce((stats->>'consecutive_preflop_folds')::integer, 0)
  ),
  ice_heart_snipe_count = greatest(
    ice_heart_snipe_count,
    coalesce((stats->>'ice_heart_snipe_count')::integer, 0)
  )
where stats ? 'consecutive_preflop_folds'
   or stats ? 'ice_heart_snipe_count';

-- Re-verify Zero-Trust RLS on `public.room_match_stats` (NO direct client access!)
alter table public.room_match_stats enable row level security;
revoke all on table public.room_match_stats from public, anon, authenticated;
grant select, insert, update, delete on table public.room_match_stats to service_role;

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'room_match_stats'
  loop
    execute format('drop policy if exists %I on public.room_match_stats;', v_pol.policyname);
  end loop;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. Upgrade `public.get_my_ice_heart_status(p_room_id uuid)`
--    - Zero-Trust SECURITY DEFINER reading authenticated caller's own row ONLY
--    - Reads real columns `consecutive_preflop_folds` & `ice_heart_snipe_count`
--      (with safe JSONB fallback sync) and returns:
--      `{ consecutive_preflop_folds, is_armed, ice_heart_snipe_count }`
-- ----------------------------------------------------------------------------

create or replace function public.get_my_ice_heart_status(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room_ok boolean := false;
  v_player_id uuid;
  v_is_eliminated boolean := false;
  v_col_consec integer := 0;
  v_col_snipe integer := 0;
  v_last_ice_hand integer := 0;
  v_stats jsonb := '{}'::jsonb;
  v_consec integer := 0;
  v_snipe integer := 0;
  v_is_armed boolean := false;
begin
  if v_uid is null or p_room_id is null then
    return jsonb_build_object(
      'consecutive_preflop_folds', 0,
      'is_armed', false,
      'ice_heart_snipe_count', 0
    );
  end if;

  -- Official Ranked active playing rooms ONLY (friendly & offline 100% excluded)
  select exists (
    select 1
    from public.rooms r
    where r.id = p_room_id
      and r.game_mode = 'online'
      and r.is_ranked = true
      and r.status = 'playing'
  )
  into v_room_ok;

  if not v_room_ok then
    return jsonb_build_object(
      'consecutive_preflop_folds', 0,
      'is_armed', false,
      'ice_heart_snipe_count', 0
    );
  end if;

  -- Strictly verify caller is a seated human player in this room (NEVER expose others/bots)
  select p.id, p.is_eliminated
  into v_player_id, v_is_eliminated
  from public.players p
  where p.room_id = p_room_id
    and p.user_id = v_uid
    and p.is_bot = false
  limit 1;

  if not found or v_player_id is null then
    return jsonb_build_object(
      'consecutive_preflop_folds', 0,
      'is_armed', false,
      'ice_heart_snipe_count', 0
    );
  end if;

  -- PK lookup (room_id, player_id) on sealed public.room_match_stats
  select
    coalesce(rms.consecutive_preflop_folds, 0),
    coalesce(rms.ice_heart_snipe_count, 0),
    coalesce(rms.last_ice_heart_hand, 0),
    coalesce(rms.stats, '{}'::jsonb)
  into
    v_col_consec,
    v_col_snipe,
    v_last_ice_hand,
    v_stats
  from public.room_match_stats rms
  where rms.room_id = p_room_id
    and rms.player_id = v_player_id;

  if found then
    if v_last_ice_hand > 0 then
      v_consec := greatest(0, v_col_consec);
      v_snipe := greatest(0, v_col_snipe);
    else
      v_consec := greatest(
        0,
        v_col_consec,
        coalesce((v_stats->>'consecutive_preflop_folds')::integer, 0)
      );
      v_snipe := greatest(
        0,
        v_col_snipe,
        coalesce((v_stats->>'ice_heart_snipe_count')::integer, 0)
      );
    end if;
  end if;

  v_is_armed := (not coalesce(v_is_eliminated, false)) and v_consec >= 3 and v_snipe = 0;

  return jsonb_build_object(
    'consecutive_preflop_folds', v_consec,
    'is_armed', v_is_armed,
    'ice_heart_snipe_count', v_snipe
  );
end;
$$;

revoke all on function public.get_my_ice_heart_status(uuid) from public, anon, authenticated;
grant execute on function public.get_my_ice_heart_status(uuid) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Update `public.settle_online_hand`:
--    - Respects `room_match_stats.last_ice_heart_hand = p_hand_number` so
--      counters written by `settle-hand` Edge Function are NEVER double-counted.
--    - On fallback (when not pre-updated for `p_hand_number`), writes BOTH
--      real columns (`consecutive_preflop_folds`, `ice_heart_snipe_count`,
--      `last_ice_heart_hand`) AND `stats` JSONB atomically.
--    - Preserves ALL Step 3-10 logic (`valid_hand_count`, Double Bust strict
--      ranking, preflop shove tracker, zero-human instant end) identically!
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
  v_target_id uuid;
  v_num numeric;
  v_amount integer;
  v_survivor_count integer;
  v_active_count integer;
  v_next_solo_hands integer;
  v_elim record;
  v_idx integer := 0;
  v_assigned_rank integer;
  v_next_status text;
  v_next_finish_reason text;
  v_bot_end jsonb;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_bb integer;
  v_board_len integer;
  v_is_hand_bb_walk boolean := false;
  v_p record;
  v_rms_row public.room_match_stats%rowtype;
  v_cur_stats jsonb;
  v_next_stats jsonb;
  v_prev_consec integer;
  v_prev_snipe integer;
  v_next_consec integer;
  v_next_snipe integer;
  v_prev_consec_shoves integer;
  v_prev_total_shoves integer;
  v_next_consec_shoves integer;
  v_next_total_shoves integer;
  v_shoved_preflop boolean;
  v_vpip_preflop boolean;
  v_folded_preflop boolean;
  v_is_bb_walk boolean;
  v_won_pot boolean;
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
      v_target_id := v_entry.key::uuid;
    exception when others then
      raise exception 'INVALID_RETURN_PLAYER';
    end;

    if not exists (
      select 1
      from public.players
      where room_id = p_room_id
        and (id = v_target_id or (user_id is not null and user_id = v_target_id))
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

  -- Detect pure preflop BB Walk BEFORE clearing per-hand bets
  v_board_len := coalesce(cardinality(v_room.community_cards), 0);
  v_is_hand_bb_walk := (
    p_settlement_type = 'fold_win'
    and v_board_len = 0
    and exists (
      select 1
      from public.players p_sole
      where p_sole.room_id = p_room_id
        and p_sole.is_eliminated = false
        and p_sole.is_forfeited = false
        and p_sole.is_folded = false
        and p_sole.has_acted = false
    )
  );

  for v_entry in select key, value from jsonb_each(p_total_returns)
  loop
    v_target_id := v_entry.key::uuid;
    v_amount := ((v_entry.value#>>'{}')::numeric)::integer;
    if v_amount > 0 then
      update public.players
      set chips = chips + v_amount
      where room_id = p_room_id
        and id = v_target_id;

      if not found then
        update public.players
        set chips = chips + v_amount
        where room_id = p_room_id
          and user_id = v_target_id;
      end if;
    end if;
  end loop;

  update public.players
  set
    current_bet = 0,
    total_hand_bet = 0
  where room_id = p_room_id;

  -- Record hands_played, dipped_below_5bb, Ice Heart columns & preflop shove counters
  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

  for v_p in
    select
      p.id as player_id,
      p.user_id,
      p.is_bot,
      p.chips,
      p.hand_start_chips,
      p.is_folded,
      p.has_acted
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and p.is_forfeited = false
      and p.hand_start_chips > 0
  loop
    if v_room.is_ranked = true and (v_p.is_bot = true or v_p.user_id is null) then
      continue;
    end if;

    insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
    values (p_room_id, v_p.player_id, v_p.user_id, '{}'::jsonb, now())
    on conflict (room_id, player_id) do nothing;

    select * into v_rms_row
    from public.room_match_stats
    where room_id = p_room_id
      and player_id = v_p.player_id
    for update;

    v_cur_stats := coalesce(v_rms_row.stats, '{}'::jsonb);

    v_prev_consec_shoves := coalesce((v_cur_stats->>'consecutive_preflop_shoves')::integer, 0);
    v_prev_total_shoves := coalesce((v_cur_stats->>'total_preflop_shoves')::integer, 0);

    v_vpip_preflop := (
      coalesce((v_cur_stats->>'last_preflop_vpip_hand')::integer, -1) = p_hand_number
    );
    v_shoved_preflop := (
      coalesce((v_cur_stats->>'last_preflop_shove_hand')::integer, -1) = p_hand_number
    );
    v_folded_preflop := (
      v_p.is_folded = true
      and not v_vpip_preflop
      and coalesce((v_cur_stats->>'last_preflop_fold_hand')::integer, -1) = p_hand_number
    );
    v_is_bb_walk := (
      p_settlement_type = 'fold_win'
      and v_board_len = 0
      and v_p.is_folded = false
      and v_p.has_acted = false
      and not v_vpip_preflop
    );

    -- If `settle-hand` Edge Function ALREADY computed & persisted Ice Heart columns
    -- for `p_hand_number`, preserve them strictly without double-counting!
    if coalesce(v_rms_row.last_ice_heart_hand, 0) = p_hand_number then
      v_next_consec := greatest(0, coalesce(v_rms_row.consecutive_preflop_folds, 0));
      v_next_snipe := greatest(0, coalesce(v_rms_row.ice_heart_snipe_count, 0));
    else
      v_prev_consec := greatest(
        0,
        coalesce(v_rms_row.consecutive_preflop_folds, 0),
        coalesce((v_cur_stats->>'consecutive_preflop_folds')::integer, 0)
      );
      v_prev_snipe := greatest(
        0,
        coalesce(v_rms_row.ice_heart_snipe_count, 0),
        coalesce((v_cur_stats->>'ice_heart_snipe_count')::integer, 0)
      );
      v_won_pot := (
        not v_is_bb_walk
        and (
          coalesce((p_result_json->'payouts'->>(v_p.player_id::text))::integer, 0) > 0
          or (p_settlement_type = 'fold_win' and v_p.is_folded = false)
        )
      );

      if v_folded_preflop then
        v_next_consec := v_prev_consec + 1;
        v_next_snipe := v_prev_snipe;
      elsif v_is_bb_walk then
        v_next_consec := v_prev_consec;
        v_next_snipe := v_prev_snipe;
      elsif v_p.is_folded = true and v_board_len = 0 then
        v_next_consec := 0;
        v_next_snipe := v_prev_snipe;
      else
        -- Evaluate `prev >= 3 && won_pot` STRICTLY BEFORE resetting to 0!
        if v_prev_consec >= 3 and v_won_pot then
          v_next_snipe := v_prev_snipe + 1;
        else
          v_next_snipe := v_prev_snipe;
        end if;
        v_next_consec := 0;
      end if;
    end if;

    -- Preflop all-in shove-farming tracker (BB walk preserves streak neutrally)
    if v_is_bb_walk then
      v_next_consec_shoves := v_prev_consec_shoves;
      v_next_total_shoves := v_prev_total_shoves;
    elsif v_shoved_preflop then
      v_next_consec_shoves := v_prev_consec_shoves + 1;
      v_next_total_shoves := v_prev_total_shoves + 1;
    else
      v_next_consec_shoves := 0;
      v_next_total_shoves := v_prev_total_shoves;
    end if;

    v_next_stats := v_cur_stats
      || jsonb_build_object(
        'hands_played',
        coalesce((v_cur_stats->>'hands_played')::integer, 0) + 1,
        'consecutive_preflop_folds',
        v_next_consec,
        'ice_heart_snipe_count',
        v_next_snipe,
        'consecutive_preflop_shoves',
        v_next_consec_shoves,
        'total_preflop_shoves',
        v_next_total_shoves
      )
      || case
        when (v_p.chips > 0 and v_p.chips <= v_bb * 5)
          or (v_p.hand_start_chips > 0 and v_p.hand_start_chips <= v_bb * 5)
          then jsonb_build_object('dipped_below_5bb', true)
        else '{}'::jsonb
      end;

    update public.room_match_stats
    set
      consecutive_preflop_folds = v_next_consec,
      ice_heart_snipe_count = v_next_snipe,
      last_ice_heart_hand = p_hand_number,
      stats = v_next_stats,
      updated_at = now()
    where room_id = p_room_id
      and player_id = v_p.player_id;
  end loop;

  if p_result_json ? '_handBadgeEvents' then
    perform public.record_ranked_hand_stats(p_room_id, p_result_json->'_handBadgeEvents');
  end if;

  delete from public.hand_action_events
  where room_id = p_room_id
    and hand_number = p_hand_number;

  select count(*)
  into v_survivor_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_forfeited = false
    and chips > 0;

  -- Simultaneous Double Bust Ranking: hand_start_chips DESC, seat_index ASC (strict unique rank)
  for v_elim in
    select id, hand_start_chips
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_forfeited = false
      and chips = 0
    order by hand_start_chips desc, seat_index asc
  loop
    v_assigned_rank := v_survivor_count + 1 + v_idx;

    update public.players
    set
      is_eliminated = true,
      is_folded = true,
      is_all_in = false,
      finish_rank = v_assigned_rank
    where id = v_elim.id;

    v_idx := v_idx + 1;
  end loop;

  if v_survivor_count <= 1 then
    update public.players
    set finish_rank = 1
    where room_id = p_room_id
      and is_eliminated = false
      and is_forfeited = false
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
      and is_forfeited = false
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
    p_result_json - '_handBadgeEvents'
  );

  update public.rooms
  set
    status = v_next_status,
    street = 'showdown',
    pot = 0,
    current_bet = 0,
    street_raise_count = 0,
    all_in_before_river = false,
    current_turn_seat = null,
    turn_deadline_at = null,
    solo_active_hands = v_next_solo_hands,
    finish_reason = v_next_finish_reason,
    valid_hand_count = valid_hand_count + case when v_is_hand_bb_walk then 0 else 1 end,
    last_action_text = coalesce(nullif(p_result_json->>'summaryText', ''), last_action_text),
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  if v_next_status = 'finished' and v_room.is_ranked then
    perform public.settle_ranked_room_lp(p_room_id);
  elsif v_next_status = 'playing' then
    if v_room.is_ranked then
      v_bot_end := public.check_and_finalize_ranked_zero_human_end(p_room_id, 'normal');
      if not coalesce((v_bot_end->>'finished')::boolean, false) then
        perform public.check_and_finalize_forfeit_victory(p_room_id);
      end if;
    else
      v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
      if not coalesce((v_bot_end->>'finished')::boolean, false) then
        perform public.check_and_finalize_forfeit_victory(p_room_id);
      end if;
    end if;
  end if;

  return p_result_json - '_handBadgeEvents';
end;
$$;

revoke all on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- ----------------------------------------------------------------------------
-- 4. Update `public.settle_ranked_room_lp`:
--    - Reads real column `rms.ice_heart_snipe_count` (>= 1 + Top-Half + >= 3 valid hands)
--    - Preserves Step 3-9 Elo-bomb defense (800 LP floor) & Step 3-10 3-valid-hand gate!
-- ----------------------------------------------------------------------------

create or replace function public.settle_ranked_room_lp(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.rooms%rowtype;
  v_total_players integer := 0;
  v_top_half_cutoff integer := 1;
  v_valid_hand_count integer := 0;
  v_meets_min_valid_hands boolean := false;
  v_is_top_half boolean := false;
  v_missing record;
  v_fallback_nick text;
  v_player record;
  v_profile public.player_profiles%rowtype;
  v_stats jsonb;
  v_rms_snipe_count integer := 0;
  v_pre_lps jsonb := '{}'::jsonb;
  v_seat_lp integer;
  v_room_median_lp numeric;
  v_calc jsonb;
  v_table_median_int integer;
  v_lp_before integer;
  v_pre_games integer;
  v_base_delta integer;
  v_elo_delta integer;
  v_shield_applied boolean;
  v_lp_after integer;
  v_lp_delta integer;
  v_next_games integer;
  v_next_wins integer;
  v_next_streak integer;
  v_next_best_streak integer;
  v_kst_today date := (now() at time zone 'Asia/Seoul')::date;
  v_earned_ticket boolean;
  v_ticket_capped boolean;
  v_next_tickets integer;
  v_next_reward_date date;
  v_dipped_5bb boolean;
  v_bust_kills integer;
  v_cnt integer;
  v_match_unlocked text[];
  v_did_unlock boolean;
  v_settled_count integer := 0;
begin
  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    return jsonb_build_object('settled', false, 'reason', 'ROOM_NOT_FOUND');
  end if;

  if v_room.status <> 'finished' then
    return jsonb_build_object('settled', false, 'reason', 'ROOM_NOT_FINISHED');
  end if;

  if v_room.is_ranked <> true or v_room.game_mode <> 'online' then
    return jsonb_build_object('settled', false, 'reason', 'NOT_RANKED_ONLINE_ROOM');
  end if;

  if v_room.lp_settled = true then
    return jsonb_build_object('settled', false, 'reason', 'ALREADY_SETTLED');
  end if;

  select count(*) into v_total_players
  from public.players
  where room_id = p_room_id;

  v_top_half_cutoff := ceil(greatest(v_total_players, 1)::numeric / 2.0)::integer;
  v_valid_hand_count := coalesce(v_room.valid_hand_count, 0);
  v_meets_min_valid_hands := (v_valid_hand_count >= 3);

  for v_missing in
    select p.user_id, p.nickname
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and not exists (
        select 1 from public.player_profiles pp where pp.user_id = p.user_id
      )
  loop
    v_fallback_nick := left(btrim(coalesce(nullif(v_missing.nickname, ''), 'Player')), 12);
    if char_length(v_fallback_nick) < 2 then
      v_fallback_nick := 'P_' || substr(replace(v_missing.user_id::text, '-', ''), 1, 8);
    end if;

    begin
      insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
      values (v_missing.user_id, v_fallback_nick, 1000, null)
      on conflict (user_id) do nothing;
    exception
      when unique_violation then
        insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
        values (
          v_missing.user_id,
          'P_' || substr(replace(v_missing.user_id::text, '-', ''), 1, 8),
          1000,
          null
        )
        on conflict (user_id) do nothing;
    end;
  end loop;

  perform 1
  from public.player_profiles pp
  where pp.user_id in (
    select p.user_id
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.lp_settled = false
  )
  order by pp.user_id asc
  for update;

  for v_player in
    select
      p.id,
      p.is_bot,
      p.bot_lp,
      p.lp_before,
      pp.lp as profile_lp
    from public.players p
    left join public.player_profiles pp
      on p.is_bot = false and p.user_id = pp.user_id
    where p.room_id = p_room_id
  loop
    v_seat_lp := greatest(
      800,
      coalesce(
        v_player.lp_before,
        case when v_player.is_bot then nullif(v_player.bot_lp, 0) else nullif(v_player.profile_lp, 0) end,
        1000
      )
    );
    v_pre_lps := jsonb_set(v_pre_lps, array[v_player.id::text], to_jsonb(v_seat_lp), true);
  end loop;

  v_room_median_lp := private.compute_ranked_room_median_lp(p_room_id);

  for v_player in
    select
      p.id,
      p.user_id,
      p.is_bot,
      p.bot_lp,
      p.lp_settled,
      p.is_forfeited,
      p.finish_rank as existing_finish_rank,
      row_number() over (
        order by
          p.finish_rank asc nulls last,
          p.chips desc,
          p.hand_start_chips desc,
          p.seat_index asc
      )::integer as resolved_rank
    from public.players p
    where p.room_id = p_room_id
    order by resolved_rank asc
  loop
    if v_player.lp_settled = true then
      continue;
    end if;

    v_lp_before := greatest(800, coalesce((v_pre_lps->>(v_player.id::text))::integer, 1000));

    if v_player.is_bot or v_player.user_id is null then
      v_calc := private.compute_ranked_lp_outcome(
        v_player.resolved_rank,
        v_lp_before,
        v_room_median_lp,
        99,
        true
      );

      update public.players
      set
        finish_rank = v_player.resolved_rank,
        lp_before = (v_calc->>'lp_before')::integer,
        lp_base_delta = (v_calc->>'base_delta')::integer,
        lp_elo_delta = (v_calc->>'elo_delta')::integer,
        lp_shield_applied = false,
        lp_table_avg = (v_calc->>'room_median_lp')::integer,
        lp_delta = (v_calc->>'lp_delta')::integer,
        lp_after = (v_calc->>'lp_after')::integer,
        lp_settled = true
      where id = v_player.id;

      continue;
    end if;

    select * into v_profile
    from public.player_profiles pp
    where pp.user_id = v_player.user_id;

    v_stats := '{}'::jsonb;
    v_rms_snipe_count := 0;

    select
      coalesce(rms.stats, '{}'::jsonb),
      coalesce(rms.ice_heart_snipe_count, 0)
    into
      v_stats,
      v_rms_snipe_count
    from public.room_match_stats rms
    where rms.room_id = p_room_id
      and rms.player_id = v_player.id;

    v_stats := coalesce(v_stats, '{}'::jsonb);
    v_rms_snipe_count := greatest(
      0,
      coalesce(v_rms_snipe_count, 0),
      coalesce((v_stats->>'ice_heart_snipe_count')::integer, 0)
    );

    v_is_top_half := v_meets_min_valid_hands
      and (not coalesce(v_player.is_forfeited, false))
      and (v_player.resolved_rank <= v_top_half_cutoff);
    v_pre_games := coalesce(v_profile.games_played, 0);

    v_calc := private.compute_ranked_lp_outcome(
      v_player.resolved_rank,
      v_lp_before,
      v_room_median_lp,
      v_pre_games,
      false
    );

    v_base_delta := (v_calc->>'base_delta')::integer;
    v_elo_delta := (v_calc->>'elo_delta')::integer;
    v_shield_applied := coalesce((v_calc->>'shield_applied')::boolean, false);
    v_table_median_int := (v_calc->>'room_median_lp')::integer;
    v_lp_delta := (v_calc->>'lp_delta')::integer;
    v_lp_after := (v_calc->>'lp_after')::integer;

    v_next_games := v_pre_games + 1;
    v_next_wins := coalesce(v_profile.first_place_count, 0) + case when v_player.resolved_rank = 1 and not coalesce(v_player.is_forfeited, false) then 1 else 0 end;
    v_next_streak := case
      when v_player.resolved_rank = 1 and not coalesce(v_player.is_forfeited, false) then coalesce(v_profile.current_win_streak, 0) + 1
      else 0
    end;
    v_next_best_streak := greatest(coalesce(v_profile.best_win_streak, 0), v_next_streak);

    v_earned_ticket := false;
    v_ticket_capped := false;
    v_next_tickets := coalesce(v_profile.god_eye_tickets, 0);
    v_next_reward_date := v_profile.last_first_win_reward_date;

    if v_meets_min_valid_hands
      and v_player.resolved_rank = 1
      and not coalesce(v_player.is_forfeited, false)
      and (v_profile.last_first_win_reward_date is null or v_profile.last_first_win_reward_date < v_kst_today) then
      v_next_reward_date := v_kst_today;
      if v_next_tickets < 10 then
        v_next_tickets := least(v_next_tickets + 1, 10);
        v_earned_ticket := true;
      else
        v_ticket_capped := true;
      end if;
    end if;

    update public.player_profiles
    set
      lp = v_lp_after,
      games_played = v_next_games,
      first_place_count = v_next_wins,
      top3_count = top3_count + case when v_player.resolved_rank <= 3 and not coalesce(v_player.is_forfeited, false) then 1 else 0 end,
      current_win_streak = v_next_streak,
      best_win_streak = v_next_best_streak,
      god_eye_tickets = v_next_tickets,
      last_first_win_reward_date = v_next_reward_date,
      updated_at = now()
    where user_id = v_player.user_id;

    v_match_unlocked := '{}'::text[];
    v_dipped_5bb := coalesce((v_stats->>'dipped_below_5bb')::boolean, false);
    v_bust_kills := coalesce((v_stats->>'bust_kills')::integer, 0);

    -- [Unconditional 1/6] first_ranked
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', least(v_next_games, 1), 1, 1, false);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;

    -- [Top-Rank 1/4] first_win
    if v_next_wins >= 1 then
      v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_win', 1, 1, 1, false);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_win'); end if;
    end if;

    -- [Unconditional 2/6] games_20
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'games_20', v_next_games, v_next_games, 20, true);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'games_20'); end if;

    -- [Unconditional 3/6] hand_full_house
    v_cnt := coalesce((v_stats->>'hand_full_house')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_full_house', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_full_house'); end if;
    end if;

    -- [Top-Half Skill 1/8] bluff_master
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'bluff_master')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'bluff_master', v_cnt, 10, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'bluff_master'); end if;
      end if;
    end if;

    -- [Unconditional 4/6] official_badbeat
    v_cnt := coalesce((v_stats->>'official_badbeat')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'official_badbeat', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'official_badbeat'); end if;
    end if;

    -- [Top-Half Skill 2/8] ice_heart (reads real column `rms.ice_heart_snipe_count >= 1`)
    if v_is_top_half and v_rms_snipe_count >= 1 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'ice_heart', v_rms_snipe_count, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'ice_heart'); end if;
    end if;

    -- [Top-Half Skill 3/8] allin_winner_10
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'allin_winner_10')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'allin_winner_10', v_cnt, 10, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'allin_winner_10'); end if;
      end if;
    end if;

    -- [Top-Half Skill 4/8] table_reaper
    if v_is_top_half and v_bust_kills >= 3 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'table_reaper', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'table_reaper'); end if;
    end if;

    -- [Top-Half Skill 5/8] hero_call
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'hero_call')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_call', v_cnt, 5, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_call'); end if;
      end if;
    end if;

    -- [Top-Half Skill 6/8] hero_fold
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'hero_fold')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_fold', v_cnt, 5, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_fold'); end if;
      end if;
    end if;

    -- [Top-Rank 2/4] phoenix (requires >= 3 valid hands)
    if v_meets_min_valid_hands
      and v_player.resolved_rank = 1
      and not coalesce(v_player.is_forfeited, false)
      and v_dipped_5bb then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'phoenix', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'phoenix'); end if;
    end if;

    -- [Top-Rank 3/4] win_streak_3
    v_did_unlock := private.sync_absolute_badge(
      v_player.user_id,
      'win_streak_3',
      v_next_streak,
      v_next_best_streak,
      3,
      true
    );
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'win_streak_3'); end if;

    -- [Top-Half Skill 7/8] seven_two_curse
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'seven_two_curse')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'seven_two_curse', v_cnt, 1, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'seven_two_curse'); end if;
      end if;
    end if;

    -- [Top-Half Skill 8/8] river_miracle
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'river_miracle')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'river_miracle', v_cnt, 5, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'river_miracle'); end if;
      end if;
    end if;

    -- [Unconditional 5/6] hand_quads
    v_cnt := coalesce((v_stats->>'hand_quads')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_quads', v_cnt, 3, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_quads'); end if;
    end if;

    -- [Unconditional 6/6] royal_blood
    v_cnt := coalesce((v_stats->>'royal_blood')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'royal_blood', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'royal_blood'); end if;
    end if;

    update public.players
    set
      finish_rank = v_player.resolved_rank,
      lp_before = v_lp_before,
      lp_base_delta = v_base_delta,
      lp_elo_delta = v_elo_delta,
      lp_shield_applied = v_shield_applied,
      lp_table_avg = v_table_median_int,
      lp_delta = v_lp_delta,
      lp_after = v_lp_after,
      lp_settled = true,
      newly_unlocked_badges = coalesce(v_match_unlocked, '{}'::text[]),
      earned_god_eye_ticket = v_earned_ticket,
      god_eye_ticket_capped = v_ticket_capped
    where id = v_player.id;

    v_settled_count := v_settled_count + 1;
  end loop;

  update public.rooms
  set
    lp_settled = true,
    lp_settled_at = now(),
    updated_at = now()
  where id = p_room_id;

  delete from public.room_match_stats where room_id = p_room_id;
  delete from public.hand_action_events where room_id = p_room_id;
  delete from public.ranked_queue
  where matched_room_id = p_room_id
    and status = 'matched';

  return jsonb_build_object(
    'settled', true,
    'settled_players', v_settled_count,
    'room_median_lp', floor(v_room_median_lp + 0.5)::integer,
    'lp_floor', 800,
    'top_half_cutoff', v_top_half_cutoff,
    'valid_hand_count', v_valid_hand_count,
    'skill_rewards_eligible', v_meets_min_valid_hands
  );
end;
$$;

revoke all on function public.settle_ranked_room_lp(uuid) from public, anon, authenticated;
grant execute on function public.settle_ranked_room_lp(uuid) to service_role;
