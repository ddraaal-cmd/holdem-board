-- ============================================================================
-- Step 3-10.3: Effective-BB Preflop All-In Defense Line (All AI Tiers) +
--              Precision-Tuned Preflop Shove-Farming Counter & Multiway Guard
--
-- Root Cause Fixed:
--   - Previously `execute_bot_turn` evaluated facing deep-stack preflop all-ins
--     via generic pot-odds thresholds (`v_eff >= v_pot_odds + 0.08..0.16`, where
--     100BB all-in pot odds are ~0.495 -> calling down to 0.575..0.655 with 33+,
--     AJo, KQo, etc.), AND the Step 3-10 shove-farming override widened all AI
--     down to `66+/A8+/KTo+/QJo/JTs` even in multiway pots.
--
-- What This Migration Changes (Preflop All-In Spots ONLY):
--   - Normal preflop opens (2~4BB) and ALL post-flop (Flop/Turn/River) decisions
--     across all 4 AI personas remain 100% UNCHANGED!
--   - Adds normalized rank/suited helper `private.should_call_preflop_allin(...)`
--     (immune to `'AK'` vs `'KA'` string-order bugs).
--   - Enters Preflop All-In Defense Branch whenever facing:
--       * Raiser is `is_all_in = true`, OR
--       * Additional call amount >= 60% of AI remaining chips (Effective All-In).
--   - Effective Stack (BB): `MIN(ai_chips + ai_current_bet, raiser_total_bet) / bb`
--   - Pot-Committed Exception: if AI already invested >= 50% of its total stack
--     into this hand, allows standard pot-odds call.
--   - 3-Tier Stack Depth Defense Line (All AI Tiers):
--       [A] Deep Stack (`effective_bb >= 25`):
--           * Base: ONLY `AA, KK, QQ, AKs, AKo` (all others strictly FOLD)
--           * Low-tier (`rookie` / `< 1100 LP`) slight exception ONLY: `JJ, AQs`
--             at <= 15% probability; `TT` and below / `AJo/ATo/KQo` ALWAYS FOLD!
--       [B] Middle Stack (`15 < effective_bb < 25`):
--           * Base: `TT+, AQs+, AK`
--           * Aggressive (`shark`) slight exception: `99, AQo` (mixed 50%)
--       [C] Short Stack (`effective_bb <= 15`):
--           * `10 < bb <= 15`: `77+, ATs+, AJo+, KQs`
--           * `bb <= 10`:      `66+, A9s+, ATo+, KJs+, QJs`
--           * `bb <= 5` with favorable pot odds (`<= 0.38`): slight pot-odds widen
--   - Precision-Tuned Preflop Shove-Farming Counter:
--       * Trigger ONLY when raiser has:
--         - `>= 3` preflop all-ins (`effective_bb >= 15`) within the last 8 hands, OR
--         - `>= 2` consecutive `20BB+` preflop all-ins.
--       * Strict Cap: Aggressive/Balanced AI widens ONLY up to `99+, AJs+, AQo+`;
--         Tight (`tag`) AI stays strictly at `JJ+, AK`.
--       * Multiway Override (>= 2 other players all-in / already called):
--         IMMEDIATELY ignores shove-farming relaxation and tightens to
--         `QQ+, AK` (`effective_bb > 15`) or `TT+, AQ+` (`effective_bb <= 15`).
--
-- Compatibility:
--   - Preserves Step 3-10.1 Ice Heart dedicated columns (`consecutive_preflop_folds`,
--     `ice_heart_snipe_count`, `last_ice_heart_hand`), Step 3-10 `valid_hand_count`
--     & Double Bust strict ranking, and Step 3-8 zero-human instant end.
--   - `settle-hand` Edge Function contains NO AI logic -> redeployment NOT needed.
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Update `private.track_ranked_player_action()`:
--    Records `last_preflop_shove_hand` AND `last_preflop_shove_bb` (effective BB
--    vs table opponent stack) on voluntary preflop all-in / >= 60% effective jams.
-- ----------------------------------------------------------------------------

create or replace function private.track_ranked_player_action()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms%rowtype;
  v_added integer;
  v_aggressor_id uuid := null;
  v_is_forced boolean;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_bb integer;
  v_is_preflop_jam boolean := false;
  v_max_opp_stack integer := 0;
  v_shove_eff_chips integer := 0;
  v_shove_bb numeric := 0;
  v_patch jsonb;
begin
  select * into v_room
  from public.rooms
  where id = new.room_id;

  -- Strictly online playing rooms ONLY (offline chip board 100% excluded)
  if not found
    or v_room.game_mode <> 'online'
    or v_room.status <> 'playing'
    or v_room.hand_number < 1 then
    return null;
  end if;

  v_is_forced := (
    coalesce(new.consecutive_timeouts, 0) > coalesce(old.consecutive_timeouts, 0)
    or coalesce(new.has_left, false) = true
    or coalesce(new.is_sitting_out, false) = true
  );

  -- 1. Preflop action tracking in sealed room_match_stats:
  --    a) Voluntary preflop call/raise/all-in on player's turn -> `last_preflop_vpip_hand`
  --       (+ `last_preflop_shove_hand` & `last_preflop_shove_bb` if voluntary preflop jam)
  --    b) Deliberate preflop fold (non-AFK/non-forced) -> `last_preflop_fold_hand`
  if v_room.street = 'preflop' then
    if v_room.current_turn_seat is not null
      and new.seat_index = v_room.current_turn_seat
      and old.is_eliminated = false
      and old.is_folded = false
      and new.total_hand_bet > old.total_hand_bet then
      if v_room.is_ranked = false or (new.is_bot = false and new.user_id is not null) then
        v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

        v_is_preflop_jam := (
          new.current_bet > coalesce(v_room.current_bet, 0)
          and (
            new.is_all_in = true
            or new.total_hand_bet >= floor(greatest(old.hand_start_chips, 1) * 0.60)::integer
          )
        );

        if v_is_preflop_jam then
          select coalesce(max(p.chips + p.current_bet), new.total_hand_bet)
          into v_max_opp_stack
          from public.players p
          where p.room_id = new.room_id
            and p.id <> new.id
            and p.is_eliminated = false
            and p.is_folded = false;

          v_shove_eff_chips := least(new.total_hand_bet, greatest(v_max_opp_stack, v_bb));
          v_shove_bb := round((v_shove_eff_chips::numeric / greatest(1, v_bb)::numeric), 2);
        end if;

        v_patch := jsonb_build_object('last_preflop_vpip_hand', v_room.hand_number)
          || case
            when v_is_preflop_jam then jsonb_build_object(
              'last_preflop_shove_hand', v_room.hand_number,
              'last_preflop_shove_bb', v_shove_bb
            )
            else '{}'::jsonb
          end;

        insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
        values (
          new.room_id,
          new.id,
          new.user_id,
          v_patch,
          pg_catalog.now()
        )
        on conflict (room_id, player_id) do update
          set
            stats = coalesce(public.room_match_stats.stats, '{}'::jsonb) || v_patch,
            updated_at = pg_catalog.now();
      end if;
    elsif old.is_folded = false
      and new.is_folded = true
      and old.is_eliminated = false then
      if not v_is_forced
        and (v_room.is_ranked = false or (new.is_bot = false and new.user_id is not null)) then
        insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
        values (
          new.room_id,
          new.id,
          new.user_id,
          jsonb_build_object('last_preflop_fold_hand', v_room.hand_number),
          pg_catalog.now()
        )
        on conflict (room_id, player_id) do update
          set
            stats = jsonb_set(
              coalesce(public.room_match_stats.stats, '{}'::jsonb),
              '{last_preflop_fold_hand}',
              to_jsonb(v_room.hand_number),
              true
            ),
            updated_at = pg_catalog.now();
      end if;
    end if;
    return null;
  end if;

  -- 2. Turn/River active turn actions -> sealed hand_action_events (bluff_master, hero_call, hero_fold)
  if v_room.street in ('turn', 'river')
    and v_room.current_turn_seat is not null
    and new.seat_index = v_room.current_turn_seat
    and old.is_eliminated = false
    and old.is_folded = false then

    if v_room.last_aggressor_seat is not null and v_room.last_aggressor_seat <> new.seat_index then
      select p.id into v_aggressor_id
      from public.players p
      where p.room_id = new.room_id
        and p.seat_index = v_room.last_aggressor_seat
      limit 1;
    end if;

    v_added := greatest(0, coalesce(new.total_hand_bet, 0) - coalesce(old.total_hand_bet, 0));

    if old.is_folded = false and new.is_folded = true then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'fold',
        greatest(0, coalesce(v_room.current_bet, 0) - coalesce(old.current_bet, 0)),
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        v_is_forced
      );
    elsif v_added > 0 and (coalesce(old.current_bet, 0) + v_added) > coalesce(v_room.current_bet, 0) then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'bet_or_raise',
        v_added,
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        false
      );
    elsif v_added > 0 and (coalesce(old.current_bet, 0) + v_added) <= coalesce(v_room.current_bet, 0) then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'call',
        v_added,
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        false
      );
    end if;
  end if;

  return null;
end;
$$;

revoke all on function private.track_ranked_player_action() from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Update `public.settle_online_hand()`:
--    - Preserves Step 3-10.1 dedicated Ice Heart columns & `last_ice_heart_hand`
--      idempotency, `valid_hand_count`, Double Bust strict ranking, and Step 3-8
--      zero-human instant end identically!
--    - Upgrades shove-farming history to exact BB-aware metrics:
--      * `preflop_shove_15bb_hands`: rolling 8-hand window of `>= 15BB` preflop shoves
--      * `consecutive_20bb_preflop_shoves`: consecutive `>= 20BB` preflop shoves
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
  v_prev_consec_20bb integer;
  v_next_consec_20bb integer;
  v_prev_15bb_hands jsonb;
  v_next_15bb_hands jsonb;
  v_shoved_preflop boolean;
  v_shove_bb numeric;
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

    v_vpip_preflop := (
      coalesce((v_cur_stats->>'last_preflop_vpip_hand')::integer, -1) = p_hand_number
    );
    v_shoved_preflop := (
      coalesce((v_cur_stats->>'last_preflop_shove_hand')::integer, -1) = p_hand_number
    );
    v_shove_bb := coalesce((v_cur_stats->>'last_preflop_shove_bb')::numeric, 0);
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

    -- Preserve Ice Heart counters if `settle-hand` already persisted them for `p_hand_number`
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
        if v_prev_consec >= 3 and v_won_pot then
          v_next_snipe := v_prev_snipe + 1;
        else
          v_next_snipe := v_prev_snipe;
        end if;
        v_next_consec := 0;
      end if;
    end if;

    -- Precision-tuned BB-aware preflop shove-farming history:
    --   1) Rolling 8-hand window of `effective_bb >= 15` preflop shoves (`preflop_shove_15bb_hands`)
    --   2) Consecutive `20BB+` preflop shove streak (`consecutive_20bb_preflop_shoves`)
    v_prev_15bb_hands := case
      when jsonb_typeof(v_cur_stats->'preflop_shove_15bb_hands') = 'array'
        then v_cur_stats->'preflop_shove_15bb_hands'
      else '[]'::jsonb
    end;

    select coalesce(jsonb_agg(h order by h asc), '[]'::jsonb)
    into v_next_15bb_hands
    from (
      select distinct (elem::text)::integer as h
      from jsonb_array_elements(v_prev_15bb_hands) as elem
      where (elem::text)::integer >= p_hand_number - 7
        and (elem::text)::integer < p_hand_number
      union
      select p_hand_number
      where v_shoved_preflop and v_shove_bb >= 15
    ) t;

    v_prev_consec_20bb := coalesce((v_cur_stats->>'consecutive_20bb_preflop_shoves')::integer, 0);
    if v_is_bb_walk then
      v_next_consec_20bb := v_prev_consec_20bb;
    elsif v_shoved_preflop and v_shove_bb >= 20 then
      v_next_consec_20bb := v_prev_consec_20bb + 1;
    else
      v_next_consec_20bb := 0;
    end if;

    v_next_stats := v_cur_stats
      || jsonb_build_object(
        'hands_played',
        coalesce((v_cur_stats->>'hands_played')::integer, 0) + 1,
        'consecutive_preflop_folds',
        v_next_consec,
        'ice_heart_snipe_count',
        v_next_snipe,
        'preflop_shove_15bb_hands',
        v_next_15bb_hands,
        'consecutive_20bb_preflop_shoves',
        v_next_consec_20bb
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
-- 3. Pure Normalized Preflop All-In Defense Helper (`private.should_call_preflop_allin`)
--    - Normalizes 2 hole cards into `(v_hi, v_lo, v_is_pair, v_is_suited)` so
--      card order (`"As","Kc"` vs `"Kc","As"`) NEVER causes mismatch bugs.
--    - Enforces:
--      * Multiway hard tightening (overrides shove-farming immediately!)
--      * Pot-committed exception (>= 50% of total stack already invested)
--      * Precision-tuned shove-farming cap (`99+, AJs+, AQo+` for aggressive/balanced;
--        `JJ+, AK` for tight `tag`)
--      * 3-Tier Effective BB Defense Line for ALL AI tiers:
--        - Deep (`>= 25BB`): `QQ+, AK` (+ `JJ/AQs` <= 15% ONLY for low-tier AI)
--        - Mid (`15 < bb < 25`): `TT+, AQs+, AK` (+ `99/AQo` slight exception for `shark`)
--        - Short (`10 < bb <= 15`): `77+, ATs+, AJo+, KQs`
--        - Short (`<= 10BB`): `66+, A9s+, ATo+, KJs+, QJs` (+ `<= 5BB` pot-odds widen)
-- ----------------------------------------------------------------------------

create or replace function private.should_call_preflop_allin(
  p_hole text[],
  p_effective_bb numeric,
  p_pot_odds numeric,
  p_persona text,
  p_bot_lp integer,
  p_is_multiway boolean,
  p_is_shove_spammer boolean,
  p_is_pot_committed boolean,
  p_roll numeric
)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_r1 integer := 0;
  v_r2 integer := 0;
  v_s1 text := '';
  v_s2 text := '';
  v_hi integer := 0;
  v_lo integer := 0;
  v_is_pair boolean := false;
  v_is_suited boolean := false;
  v_strength numeric := 0;
  v_is_qq_plus_ak boolean := false;
  v_is_jj_plus_ak boolean := false;
  v_is_tt_plus_aqs_ak boolean := false;
  v_is_tt_plus_aq boolean := false;
  v_is_99_plus_ajs_aqo boolean := false;
  v_is_low_tier boolean := false;
begin
  if coalesce(cardinality(p_hole), 0) <> 2 then
    return false;
  end if;

  v_r1 := private.card_rank_value(p_hole[1]);
  v_r2 := private.card_rank_value(p_hole[2]);
  if v_r1 < 2 or v_r2 < 2 then
    return false;
  end if;

  v_s1 := right(p_hole[1], 1);
  v_s2 := right(p_hole[2], 1);
  v_hi := greatest(v_r1, v_r2);
  v_lo := least(v_r1, v_r2);
  v_is_pair := (v_hi = v_lo);
  v_is_suited := (v_s1 <> '' and v_s1 = v_s2);

  -- Normalized hand group predicates (14=A, 13=K, 12=Q, 11=J, 10=T)
  v_is_qq_plus_ak := (v_is_pair and v_hi >= 12) or (v_hi = 14 and v_lo = 13);
  v_is_jj_plus_ak := (v_is_pair and v_hi >= 11) or (v_hi = 14 and v_lo = 13);
  v_is_tt_plus_aqs_ak :=
    (v_is_pair and v_hi >= 10)
    or (v_hi = 14 and v_lo = 13)
    or (v_hi = 14 and v_lo = 12 and v_is_suited);
  v_is_tt_plus_aq :=
    (v_is_pair and v_hi >= 10)
    or (v_hi = 14 and v_lo >= 12);
  v_is_99_plus_ajs_aqo :=
    (v_is_pair and v_hi >= 9)
    or (v_hi = 14 and v_lo >= 12)
    or (v_hi = 14 and v_lo = 11 and v_is_suited);

  -- 0) Pot-Committed Exception (AI already committed >= 50% of its total stack, e.g. 3-bet vs 4-bet jam)
  if coalesce(p_is_pot_committed, false) then
    v_strength := private.evaluate_bot_hand_strength(p_hole, '{}'::text[]);
    return v_is_pair
      or v_hi = 14
      or (v_hi >= 12 and v_lo >= 10)
      or v_strength >= greatest(0.36, coalesce(p_pot_odds, 0.35) + 0.04);
  end if;

  -- 1) Multiway Hard Defense (>= 2 other players already all-in / called):
  --    IMMEDIATELY ignores any shove-farming relaxation!
  if coalesce(p_is_multiway, false) then
    if coalesce(p_effective_bb, 100) > 15 then
      return v_is_qq_plus_ak; -- Deep / Middle multiway: strictly QQ+, AK
    else
      return v_is_tt_plus_aq; -- Short multiway: strictly TT+, AQ+
    end if;
  end if;

  -- 2) Heads-Up vs Verified Shove-Spammer (`>= 3` 15BB+ shoves in 8 hands OR `>= 2` consecutive 20BB+ shoves)
  --    Applies ONLY on deep/middle stacks (> 15BB); short stacks use standard push/fold below.
  if coalesce(p_is_shove_spammer, false) and coalesce(p_effective_bb, 100) > 15 then
    if p_persona = 'tag' then
      return v_is_jj_plus_ak; -- Tight AI strictly holds JJ+, AK
    else
      return v_is_99_plus_ajs_aqo; -- Aggressive/Balanced capped strictly at 99+, AJs+, AQo+
    end if;
  end if;

  -- 3) Standard 3-Tier Effective-BB Preflop All-In Defense Line (All AI Tiers)
  -- [A] Deep Stack (`effective_bb >= 25`):
  if coalesce(p_effective_bb, 100) >= 25 then
    if v_is_qq_plus_ak then
      return true;
    end if;

    -- Low-tier (rookie / 1000-LP band) slight personality exception: ONLY JJ or AQs at <= 15%
    v_is_low_tier := (p_persona = 'rookie' or coalesce(p_bot_lp, 1000) < 1100);
    if v_is_low_tier
      and (
        (v_is_pair and v_hi = 11)
        or (v_hi = 14 and v_lo = 12 and v_is_suited)
      )
      and coalesce(p_roll, 1.0) < 0.15 then
      return true;
    end if;

    -- TT and below, AJo, ATo, KQo, etc. -> ALWAYS FOLD (0% call)
    return false;
  end if;

  -- [B] Middle Stack (`15 < effective_bb < 25`):
  if coalesce(p_effective_bb, 100) > 15 then
    if v_is_tt_plus_aqs_ak then
      return true;
    end if;

    -- Aggressive (`shark`) slight exception: 99 or AQo only
    if p_persona = 'shark'
      and (
        (v_is_pair and v_hi = 9)
        or (v_hi = 14 and v_lo = 12 and not v_is_suited)
      )
      and coalesce(p_roll, 1.0) < 0.50 then
      return true;
    end if;

    return false;
  end if;

  -- [C1] Short Stack (`10 < effective_bb <= 15`): 77+, ATs+, AJo+, KQs
  if coalesce(p_effective_bb, 10) > 10 then
    return (v_is_pair and v_hi >= 7)
      or (v_hi = 14 and (v_lo >= 11 or (v_is_suited and v_lo >= 10)))
      or (v_hi = 13 and v_lo = 12 and v_is_suited);
  end if;

  -- [C2] Short Stack (`effective_bb <= 10`): 66+, A9s+, ATo+, KJs+, QJs
  if (v_is_pair and v_hi >= 6)
    or (v_hi = 14 and (v_lo >= 10 or (v_is_suited and v_lo >= 9)))
    or (v_hi = 13 and v_lo >= 11 and v_is_suited)
    or (v_hi = 12 and v_lo = 11 and v_is_suited) then
    return true;
  end if;

  -- Ultra-short (`<= 5BB`) slight pot-odds relaxation when getting good odds (<= 0.38)
  if coalesce(p_effective_bb, 10) <= 5 and coalesce(p_pot_odds, 0.5) <= 0.38 then
    return (v_is_pair and v_hi >= 5)
      or (v_hi = 14 and (v_lo >= 9 or (v_is_suited and v_lo >= 7)))
      or (v_hi = 13 and (v_lo >= 12 or (v_is_suited and v_lo >= 10)))
      or (v_hi = 12 and v_lo >= 10 and v_is_suited)
      or (v_hi = 11 and v_lo = 10 and v_is_suited);
  end if;

  return false;
end;
$$;

revoke all on function private.should_call_preflop_allin(
  text[], numeric, numeric, text, integer, boolean, boolean, boolean, numeric
) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Upgrade `public.execute_bot_turn`:
--    - Adds Preflop All-In Defense Branch BEFORE the 4-persona decision tree
--    - Leaves normal preflop opens (2~4BB) & ALL post-flop decisions untouched!
--    - Preserves `p_expected_version integer default null` version lock!
-- ----------------------------------------------------------------------------

drop function if exists public.execute_bot_turn(uuid, uuid, integer, text);

create or replace function public.execute_bot_turn(
  p_room_id uuid,
  p_expected_turn_player_id uuid,
  p_expected_hand_number integer,
  p_expected_street text,
  p_expected_version integer default null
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
  v_raiser public.players%rowtype;
  v_has_raiser boolean := false;
  v_hole_cards text[];
  v_ctx jsonb;
  v_strength numeric;
  v_is_strong_draw boolean;
  v_is_flush_board boolean;
  v_is_connected_board boolean;
  v_wetness integer;
  v_is_weak_pair boolean;
  v_is_monster boolean;
  v_is_pair boolean;
  v_high_rank integer;
  v_persona text;
  v_eff numeric;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_bb integer;
  v_stack_bb numeric;
  v_to_call integer;
  v_call_amt integer;
  v_can_check boolean;
  v_max_raise_to integer;
  v_raw_min_raise_to integer;
  v_min_raise_to integer;
  v_can_raise boolean;
  v_raise_cap integer;
  v_bot_raise_allowed boolean;
  v_pot_odds numeric;
  v_stack_ratio numeric;
  v_dist_from_btn integer;
  v_is_late_pos boolean := false;
  v_was_aggressor boolean := false;

  -- Preflop All-In Defense & Tuned Anti-Farming variables
  v_is_preflop_allin_spot boolean := false;
  v_ai_total_stack integer := 0;
  v_raiser_total_bet integer := 0;
  v_effective_bb numeric := 100;
  v_is_pot_committed boolean := false;
  v_allin_or_called_others integer := 0;
  v_is_multiway boolean := false;
  v_agg_stats jsonb := null;
  v_agg_15bb_hands jsonb := '[]'::jsonb;
  v_agg_recent_15bb_count integer := 0;
  v_agg_prev_consec_20bb integer := 0;
  v_agg_shoved_this_hand boolean := false;
  v_agg_eff_consec_20bb integer := 0;
  v_is_shove_spammer boolean := false;
  v_should_call_allin boolean := false;

  v_action text := 'check';
  v_target_bet integer := 0;
  v_added integer := 0;
  v_prev_bet integer;
  v_next_current_bet integer;
  v_next_min_raise integer;
  v_next_pot integer;
  v_next_last_aggressor integer;
  v_next_raise_count integer;
  v_action_text text;
  v_contender_count integer;
  v_next_actor public.players%rowtype;
  v_next_deadline timestamptz;
  v_actionable_count integer;
  v_alive_count integer;
  v_next_street text;
  v_street_label text;
  v_has_room_timer boolean;
  v_roll numeric := random();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if not exists (
    select 1
    from public.players
    where room_id = p_room_id
      and user_id = v_uid
      and is_bot = false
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
    raise exception 'BOTS_NOT_ALLOWED';
  end if;

  -- Strict idempotent concurrent-call / multi-human failover guards (with version lock!)
  if v_room.status <> 'playing'
    or v_room.street = 'showdown'
    or v_room.current_turn_seat is null
    or v_room.hand_number <> p_expected_hand_number
    or v_room.street <> p_expected_street
    or (p_expected_version is not null and v_room.version <> p_expected_version) then
    return jsonb_build_object(
      'status', 'SKIPPED',
      'reason', 'STATE_ALREADY_ADVANCED'
    );
  end if;

  select * into v_actor
  from public.players
  where room_id = p_room_id
    and seat_index = v_room.current_turn_seat
  for update;

  if not found
    or v_actor.id <> p_expected_turn_player_id
    or v_actor.is_bot <> true
    or v_actor.is_eliminated
    or v_actor.is_folded
    or v_actor.is_all_in then
    return jsonb_build_object(
      'status', 'SKIPPED',
      'reason', 'TURN_ALREADY_ADVANCED'
    );
  end if;

  if not exists (
    select 1
    from public.hand_decks
    where room_id = p_room_id
      and hand_number = v_room.hand_number
  ) then
    perform public.deal_online_hand(p_room_id);
    select * into v_room from public.rooms where id = p_room_id;
  end if;

  select cards
  into v_hole_cards
  from public.player_hole_cards
  where room_id = p_room_id
    and hand_number = v_room.hand_number
    and player_id = v_actor.id;

  v_ctx := private.evaluate_bot_context(
    coalesce(v_hole_cards, '{}'::text[]),
    coalesce(v_room.community_cards, '{}'::text[])
  );
  v_strength := (v_ctx->>'strength')::numeric;
  v_is_strong_draw := coalesce((v_ctx->>'is_strong_draw')::boolean, false);
  v_is_flush_board := coalesce((v_ctx->>'is_flush_board')::boolean, false);
  v_is_connected_board := coalesce((v_ctx->>'is_connected_board')::boolean, false);
  v_wetness := coalesce((v_ctx->>'wetness')::integer, 0);
  v_is_weak_pair := coalesce((v_ctx->>'is_weak_pair')::boolean, false);
  v_is_monster := coalesce((v_ctx->>'is_monster')::boolean, false);
  v_is_pair := coalesce((v_ctx->>'is_pair')::boolean, false);
  v_high_rank := coalesce((v_ctx->>'high_rank')::integer, 0);

  v_persona := coalesce(
    v_actor.bot_persona,
    case v_actor.bot_style
      when 'tight' then 'tag'
      when 'aggressive' then 'shark'
      else 'regular'
    end
  );

  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];
  v_stack_bb := v_actor.chips::numeric / greatest(1, v_bb)::numeric;
  v_to_call := greatest(0, v_room.current_bet - v_actor.current_bet);
  v_call_amt := least(v_actor.chips, v_to_call);
  v_can_check := (v_to_call = 0);
  v_max_raise_to := v_actor.current_bet + v_actor.chips;
  v_raw_min_raise_to := case
    when v_room.current_bet = 0 then v_bb
    else v_room.current_bet + greatest(v_room.min_raise, v_bb)
  end;
  v_min_raise_to := least(v_max_raise_to, v_raw_min_raise_to);
  v_can_raise := (v_actor.chips > v_to_call and v_max_raise_to > v_room.current_bet);

  v_dist_from_btn := ((v_actor.seat_index - v_room.dealer_seat) + 6) % 6;
  v_is_late_pos := (v_dist_from_btn = 0 or v_dist_from_btn = 5);
  v_was_aggressor := (v_room.last_aggressor_seat = v_actor.seat_index);

  v_raise_cap := case when v_persona = 'shark' then 3 else 2 end;
  v_bot_raise_allowed := v_can_raise and (coalesce(v_room.street_raise_count, 0) < v_raise_cap);
  v_pot_odds := v_call_amt::numeric / greatest(1, v_room.pot + v_call_amt)::numeric;
  v_stack_ratio := v_call_amt::numeric / greatest(1, v_actor.chips)::numeric;

  v_eff := least(0.99, greatest(0.05, v_strength + (random() - 0.5) * 0.08));

  -- ==========================================================================
  -- Effective-BB Preflop All-In Defense Line (ALL AI Tiers)
  --   Activates ONLY when preflop AND facing:
  --     1) Raiser is `is_all_in = true`, OR
  --     2) Additional call amount >= 60% of AI remaining chips (Effective All-In).
  --   Normal preflop opens (2~4BB) and ALL post-flop play bypass this completely!
  -- ==========================================================================
  if v_room.street = 'preflop' and v_to_call > 0 then
    select p.*
    into v_raiser
    from public.players p
    where p.room_id = p_room_id
      and p.id <> v_actor.id
      and p.is_eliminated = false
      and p.is_folded = false
      and (
        (v_room.last_aggressor_seat is not null and p.seat_index = v_room.last_aggressor_seat)
        or p.current_bet = v_room.current_bet
      )
    order by
      case when p.seat_index = v_room.last_aggressor_seat then 0 else 1 end asc,
      p.is_all_in desc,
      p.total_hand_bet desc
    limit 1;

    v_has_raiser := found;

    v_is_preflop_allin_spot := (
      (v_has_raiser and v_raiser.is_all_in = true)
      or (v_actor.chips > 0 and v_stack_ratio >= 0.60)
      or exists (
        select 1
        from public.players op
        where op.room_id = p_room_id
          and op.id <> v_actor.id
          and op.is_eliminated = false
          and op.is_folded = false
          and op.is_all_in = true
          and op.current_bet >= v_room.current_bet
      )
    );

    if v_is_preflop_allin_spot then
      v_ai_total_stack := v_actor.chips + v_actor.current_bet;
      v_raiser_total_bet := greatest(
        case when v_has_raiser then greatest(v_raiser.total_hand_bet, v_raiser.current_bet) else 0 end,
        v_room.current_bet
      );
      v_effective_bb := least(v_ai_total_stack, v_raiser_total_bet)::numeric / greatest(1, v_bb)::numeric;

      -- Pot-Committed Exception: AI already invested >= 50% of its total stack into this hand
      v_is_pot_committed := (
        v_actor.total_hand_bet::numeric / greatest(1, v_actor.chips + v_actor.total_hand_bet)::numeric
      ) >= 0.50;

      -- Multiway check: >= 2 other non-folded players are already all-in or matched the jam
      select count(*)
      into v_allin_or_called_others
      from public.players op
      where op.room_id = p_room_id
        and op.id <> v_actor.id
        and op.is_eliminated = false
        and op.is_folded = false
        and (
          op.is_all_in = true
          or op.current_bet >= v_room.current_bet
        );

      v_is_multiway := (v_allin_or_called_others >= 2);

      -- Tuned Shove-Farming Detector (ONLY evaluated when NOT multiway & raiser exists)
      if not v_is_multiway and v_has_raiser then
        select rms.stats
        into v_agg_stats
        from public.room_match_stats rms
        where rms.room_id = p_room_id
          and rms.player_id = v_raiser.id;

        if v_agg_stats is not null then
          v_agg_15bb_hands := case
            when jsonb_typeof(v_agg_stats->'preflop_shove_15bb_hands') = 'array'
              then v_agg_stats->'preflop_shove_15bb_hands'
            else '[]'::jsonb
          end;

          v_agg_shoved_this_hand := (
            coalesce((v_agg_stats->>'last_preflop_shove_hand')::integer, -1) = v_room.hand_number
          );

          select count(*)
          into v_agg_recent_15bb_count
          from (
            select distinct (elem::text)::integer as h
            from jsonb_array_elements(v_agg_15bb_hands) as elem
            where (elem::text)::integer >= v_room.hand_number - 7
              and (elem::text)::integer < v_room.hand_number
            union
            select v_room.hand_number
            where v_agg_shoved_this_hand and v_effective_bb >= 15
          ) recent_shoves;

          v_agg_prev_consec_20bb := coalesce((v_agg_stats->>'consecutive_20bb_preflop_shoves')::integer, 0);
          v_agg_eff_consec_20bb := v_agg_prev_consec_20bb + case
            when v_agg_shoved_this_hand and v_effective_bb >= 20 then 1
            else 0
          end;

          v_is_shove_spammer := (
            v_agg_recent_15bb_count >= 3
            or v_agg_eff_consec_20bb >= 2
          );
        end if;
      end if;

      v_should_call_allin := private.should_call_preflop_allin(
        coalesce(v_hole_cards, '{}'::text[]),
        v_effective_bb,
        v_pot_odds,
        v_persona,
        v_actor.bot_lp,
        v_is_multiway,
        v_is_shove_spammer,
        v_is_pot_committed,
        v_roll
      );
    end if;
  end if;

  -- ==========================================================================
  -- Decision Router:
  --   1) Preflop All-In Defense Branch (strict stack-depth call/fold)
  --   2) Normal 4-Persona Decision Engine (2~4BB opens & ALL post-flop play)
  -- ==========================================================================
  if v_is_preflop_allin_spot then
    if not v_should_call_allin then
      v_action := 'fold';
    elsif v_can_raise and (
      not coalesce(v_raiser.is_all_in, false)
      or (
        v_is_pair
        and v_high_rank >= 13
        and exists (
          select 1
          from public.players op
          where op.room_id = p_room_id
            and op.id <> v_actor.id
            and op.is_eliminated = false
            and op.is_folded = false
            and op.is_all_in = false
        )
      )
    ) then
      v_action := 'raise';
      v_target_bet := v_max_raise_to;
    else
      v_action := 'call';
    end if;

  elsif v_persona = 'rookie' then
    if v_can_check then
      if v_bot_raise_allowed and (v_eff >= 0.72 or (v_eff >= 0.58 and v_roll < 0.22) or v_roll < 0.03) then
        v_action := 'raise';
        v_target_bet := case
          when v_room.street = 'preflop' then v_bb * 2
          else greatest(v_bb, round((v_room.pot * 0.50) / 5.0)::integer * 5)
        end;
      else
        v_action := 'check';
      end if;
    else
      if v_bot_raise_allowed and v_eff >= 0.88 and v_roll < 0.65 then
        v_action := 'raise';
        v_target_bet := v_room.current_bet + greatest(v_room.min_raise, round((v_room.pot * 0.50) / 5.0)::integer * 5);
      elsif (v_room.street = 'preflop' and v_to_call <= v_bb * 3 and v_eff >= 0.30)
        or (v_room.street <> 'preflop' and (v_is_weak_pair or v_is_strong_draw) and v_stack_ratio <= 0.55)
        or v_eff >= least(0.60, v_pot_odds + 0.08)
        or (v_to_call <= v_bb and v_eff >= 0.24) then
        v_action := 'call';
      else
        v_action := 'fold';
      end if;
    end if;

  elsif v_persona = 'regular' then
    if v_can_check then
      if v_bot_raise_allowed and (
        (v_room.street = 'preflop' and ((v_is_late_pos and v_eff >= 0.44) or v_eff >= 0.54))
        or (v_room.street = 'flop' and (
          v_eff >= 0.62
          or (v_was_aggressor and v_roll < 0.60)
          or (v_is_late_pos and v_roll < 0.45)
          or (v_is_strong_draw and v_roll < 0.28)
        ))
        or (v_room.street in ('turn', 'river') and (
          v_eff >= 0.68
          or (v_room.street = 'turn' and v_is_strong_draw and v_roll < 0.22)
          or v_roll < 0.08
        ))
      ) then
        v_action := 'raise';
        if v_room.street = 'preflop' then
          v_target_bet := round((v_bb * 2.5) / 5.0)::integer * 5;
        else
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.50 + random() * 0.20)) / 5.0)::integer * 5);
        end if;
      else
        v_action := 'check';
      end if;
    else
      if v_bot_raise_allowed and (
        v_eff >= 0.82
        or (v_room.street = 'preflop' and v_eff >= 0.76 and v_roll < 0.45)
        or (v_room.street in ('flop', 'turn') and v_is_strong_draw and v_roll < 0.18 and v_stack_ratio < 0.35)
      ) then
        v_action := 'raise';
        v_target_bet := v_room.current_bet + greatest(v_room.min_raise, round(((v_room.pot * 0.60) + v_to_call) / 5.0)::integer * 5);
      elsif (v_room.street = 'preflop' and v_to_call <= v_bb * 3 and (v_eff >= (case when v_is_late_pos then 0.36 else 0.42 end)))
        or (v_room.street in ('flop', 'turn') and v_is_strong_draw and v_pot_odds <= 0.34)
        or v_eff >= least(0.66, v_pot_odds + 0.13)
        or (v_to_call <= v_bb and v_eff >= 0.34) then
        v_action := 'call';
      else
        v_action := 'fold';
      end if;
    end if;

  elsif v_persona = 'tag' then
    if v_can_check then
      if v_bot_raise_allowed and (
        (v_room.street = 'preflop' and ((v_is_late_pos and v_eff >= 0.46) or v_eff >= 0.58))
        or (v_room.street = 'flop' and (
          v_eff >= 0.64
          or (v_was_aggressor and v_wetness <= 1 and v_roll < 0.68)
          or (v_is_strong_draw and v_roll < 0.38)
        ))
        or (v_room.street = 'turn' and (
          v_eff >= (case when v_is_flush_board or v_is_connected_board then 0.72 else 0.66 end)
          or (v_is_strong_draw and v_roll < 0.25)
          or v_roll < 0.08
        ))
        or (v_room.street = 'river' and (
          (v_eff >= 0.63 and not v_is_flush_board)
          or v_eff >= 0.74
          or v_roll < 0.09
        ))
      ) then
        v_action := 'raise';
        if v_room.street = 'preflop' then
          v_target_bet := round((v_bb * (case when v_eff >= 0.84 then 3.0 else 2.5 end)) / 5.0)::integer * 5;
        elsif v_room.street = 'river' and v_eff < 0.76 then
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.42 + random() * 0.13)) / 5.0)::integer * 5);
        else
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.55 + random() * 0.20)) / 5.0)::integer * 5);
        end if;
      else
        v_action := 'check';
      end if;
    else
      if v_bot_raise_allowed and (
        v_eff >= 0.80
        or (v_room.street = 'preflop' and ((v_is_late_pos and v_eff >= 0.70 and v_roll < 0.58) or (v_eff >= 0.78 and v_roll < 0.65)))
        or (v_room.street in ('flop', 'turn') and v_is_strong_draw and v_roll < 0.24 and v_stack_ratio < 0.30)
      ) then
        v_action := 'raise';
        v_target_bet := v_room.current_bet + greatest(v_room.min_raise, round(((v_room.pot * 0.65) + v_to_call) / 5.0)::integer * 5);
      elsif (v_is_flush_board or v_is_connected_board) and not v_is_monster and v_pot_odds > 0.30 and not v_is_strong_draw then
        v_action := case when v_eff >= 0.70 then 'call' else 'fold' end;
      elsif (v_room.street = 'preflop' and v_to_call <= v_bb * 3 and v_eff >= (case when v_is_late_pos then 0.42 else 0.50 end))
        or (v_room.street in ('flop', 'turn') and v_is_strong_draw and v_pot_odds <= 0.32)
        or v_eff >= least(0.70, v_pot_odds + 0.16) then
        v_action := 'call';
      else
        v_action := 'fold';
      end if;
    end if;

  else
    -- 4) SHARK
    if v_room.street = 'preflop' and v_stack_bb <= 12 then
      if v_eff >= (case when v_is_late_pos then 0.44 else 0.54 end) then
        if v_can_raise then
          v_action := 'raise';
          v_target_bet := v_max_raise_to;
        else
          v_action := 'call';
        end if;
      elsif v_can_check then
        v_action := 'check';
      else
        v_action := 'fold';
      end if;
    elsif v_can_check then
      if v_room.street in ('flop', 'turn') and v_is_monster and not v_is_late_pos and v_roll < 0.35 then
        v_action := 'check';
      elsif v_bot_raise_allowed and (
        (v_room.street = 'preflop' and ((v_is_late_pos and v_eff >= 0.42) or v_eff >= 0.54))
        or (v_room.street = 'flop' and (
          v_eff >= 0.62
          or (v_was_aggressor and v_roll < 0.65)
          or (v_is_strong_draw and v_roll < 0.50)
          or (v_is_late_pos and v_roll < 0.20)
        ))
        or (v_room.street = 'turn' and (
          v_eff >= 0.68
          or (v_is_strong_draw and v_roll < 0.42)
          or (v_was_aggressor and v_roll < 0.22)
        ))
        or (v_room.street = 'river' and (
          v_eff >= 0.78
          or (v_eff < 0.40 and v_roll < 0.18)
        ))
      ) then
        v_action := 'raise';
        if v_room.street = 'preflop' then
          v_target_bet := round((v_bb * (case when v_eff >= 0.82 then 3.0 else 2.5 end)) / 5.0)::integer * 5;
        elsif v_room.street = 'river' then
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.70 + random() * 0.25)) / 5.0)::integer * 5);
        else
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.55 + random() * 0.25)) / 5.0)::integer * 5);
        end if;
      else
        v_action := 'check';
      end if;
    else
      if v_bot_raise_allowed and (
        (v_is_monster and v_roll < 0.72)
        or (v_room.street = 'preflop' and (
          v_eff >= 0.74
          or (v_is_late_pos and coalesce(v_room.street_raise_count, 0) <= 1 and v_eff >= 0.56 and v_roll < 0.22)
          or (coalesce(v_room.street_raise_count, 0) = 2 and v_eff >= 0.86)
        ))
        or (v_room.street in ('flop', 'turn') and v_is_strong_draw and v_roll < 0.34 and v_stack_ratio < 0.42)
        or (v_room.street = 'river' and v_eff < 0.35 and v_stack_ratio < 0.30 and v_roll < 0.12)
      ) then
        v_action := 'raise';
        if v_eff >= 0.90 and v_actor.chips <= greatest(v_bb * 5, (v_room.pot * 1.4)::integer) then
          v_target_bet := v_max_raise_to;
        else
          v_target_bet := v_room.current_bet + greatest(v_room.min_raise, round(((v_room.pot * 0.75) + v_to_call) / 5.0)::integer * 5);
        end if;
      elsif (v_is_flush_board or v_is_connected_board) and not v_is_monster and v_pot_odds > 0.34 and not v_is_strong_draw then
        v_action := case when v_eff >= 0.68 then 'call' else 'fold' end;
      elsif (v_room.street = 'preflop' and v_to_call <= v_bb * 3.5 and v_eff >= (case when v_is_late_pos then 0.38 else 0.46 end))
        or (v_room.street in ('flop', 'turn') and v_is_strong_draw and v_pot_odds <= 0.35)
        or v_eff >= least(0.68, v_pot_odds + 0.14)
        or (v_to_call <= v_bb and v_eff >= 0.32) then
        v_action := 'call';
      else
        v_action := 'fold';
      end if;
    end if;
  end if;

  if v_action = 'raise' then
    if not v_can_raise then
      v_action := case when v_can_check then 'check' else 'call' end;
    else
      if v_target_bet >= v_actor.current_bet + floor(v_actor.chips * 0.76)::integer then
        v_target_bet := v_max_raise_to;
      end if;
      v_target_bet := least(v_max_raise_to, greatest(v_min_raise_to, v_target_bet));
    end if;
  end if;

  v_prev_bet := v_room.current_bet;
  v_next_current_bet := v_room.current_bet;
  v_next_min_raise := v_room.min_raise;
  v_next_pot := v_room.pot;
  v_next_last_aggressor := v_room.last_aggressor_seat;
  v_next_raise_count := coalesce(v_room.street_raise_count, 0);

  if v_action = 'fold' then
    update public.players
    set
      is_folded = true,
      has_acted = true
    where id = v_actor.id;

    v_action_text := v_actor.nickname || ' 폴드';

  elsif v_action = 'check' then
    update public.players
    set has_acted = true
    where id = v_actor.id;

    v_action_text := v_actor.nickname || ' 체크';

  elsif v_action = 'call' then
    v_added := v_call_amt;
    v_next_pot := v_next_pot + v_added;

    update public.players
    set
      chips = chips - v_added,
      current_bet = current_bet + v_added,
      total_hand_bet = total_hand_bet + v_added,
      has_acted = true,
      is_all_in = (chips - v_added = 0)
    where id = v_actor.id
    returning * into v_actor;

    if v_actor.is_all_in then
      v_action_text := v_actor.nickname || ' 올인 콜 (' || v_actor.current_bet::text || ')';
    else
      v_action_text := v_actor.nickname || ' 콜 (' || v_added::text || ')';
    end if;

  elsif v_action = 'raise' then
    v_added := v_target_bet - v_actor.current_bet;
    v_next_pot := v_next_pot + v_added;
    v_next_current_bet := v_target_bet;
    if (v_target_bet - v_prev_bet) >= v_room.min_raise then
      v_next_min_raise := (v_target_bet - v_prev_bet);
    end if;
    v_next_last_aggressor := v_actor.seat_index;
    v_next_raise_count := v_next_raise_count + 1;

    update public.players
    set
      chips = chips - v_added,
      current_bet = v_target_bet,
      total_hand_bet = total_hand_bet + v_added,
      has_acted = true,
      is_all_in = (chips - v_added = 0)
    where id = v_actor.id
    returning * into v_actor;

    update public.players
    set has_acted = false
    where room_id = p_room_id
      and id <> v_actor.id
      and is_eliminated = false
      and is_folded = false
      and is_all_in = false;

    if v_actor.is_all_in then
      v_action_text := v_actor.nickname || ' 올인! (' || v_target_bet::text || ')';
    elsif v_prev_bet = 0 then
      v_action_text := v_actor.nickname || ' 벳 ' || v_target_bet::text;
    else
      v_action_text := v_actor.nickname || ' 레이즈 ' || v_target_bet::text;
    end if;
  end if;

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);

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
      pot = v_next_pot,
      current_bet = v_next_current_bet,
      min_raise = v_next_min_raise,
      last_aggressor_seat = v_next_last_aggressor,
      street_raise_count = v_next_raise_count,
      current_turn_seat = null,
      turn_deadline_at = null,
      last_action_text = v_action_text || ' · 전원 폴드 정산 중...',
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'status', 'ACTED',
      'action', v_action,
      'entered_showdown', true
    );
  end if;

  select * into v_next_actor
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false
    and is_all_in = false
    and (has_acted = false or current_bet < v_next_current_bet)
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
      pot = v_next_pot,
      current_bet = v_next_current_bet,
      min_raise = v_next_min_raise,
      last_aggressor_seat = v_next_last_aggressor,
      street_raise_count = v_next_raise_count,
      current_turn_seat = v_next_actor.seat_index,
      turn_deadline_at = v_next_deadline,
      last_action_text = v_action_text,
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'status', 'ACTED',
      'action', v_action,
      'next_turn_seat', v_next_actor.seat_index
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
      street = 'showdown',
      pot = v_next_pot,
      current_bet = v_next_current_bet,
      min_raise = v_next_min_raise,
      last_aggressor_seat = v_next_last_aggressor,
      street_raise_count = v_next_raise_count,
      all_in_before_river = case
        when v_room.street <> 'river' and v_actionable_count <= 1 then true
        else all_in_before_river
      end,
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
      'status', 'ACTED',
      'action', v_action,
      'entered_showdown', true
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
    street = v_next_street,
    pot = v_next_pot,
    current_bet = 0,
    min_raise = v_bb,
    last_aggressor_seat = null,
    street_raise_count = 0,
    current_turn_seat = v_next_actor.seat_index,
    turn_deadline_at = v_next_deadline,
    last_action_text = v_action_text || ' · ' || v_street_label || ' 진행',
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  perform public.deal_community_cards(p_room_id, v_next_street);

  return jsonb_build_object(
    'status', 'ACTED',
    'action', v_action,
    'next_street', v_next_street,
    'next_turn_seat', v_next_actor.seat_index
  );
end;
$$;

revoke all on function public.execute_bot_turn(uuid, uuid, integer, text, integer) from public, anon;
grant execute on function public.execute_bot_turn(uuid, uuid, integer, text, integer) to authenticated;
