-- ============================================================================
-- Step 4-5: 8-Level Blind Progression, Elimination Instant Blind-Up (+1/hand,
--           Count Reset) & Final Turbo (5-Hand Heads-Up)
--
-- Blind Table (Starting 1,000 chips):
--   1: 5/10 -> 2: 10/20 -> 3: 15/30 -> 4: 25/50 -> 5: 50/100
--   -> 6: 80/160 -> 7: 120/240 -> 8: 200/400 (MAX)
--
-- Preserves 100% of:
--   - Phase 4 AI God's Eye tables, RLS, pg_cron jobs & TTS untouched
--   - Zero-Trust RPC privileges (settle_online_hand, try_match_ranked_queue
--     strictly service_role ONLY)
--   - Elo Bomb Defense, Ice Heart Sniper, AI 25BB Preflop All-In Hard Guard
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- 1. Add multiplayer-synced blind progression columns to public.rooms
alter table public.rooms
  add column if not exists blind_level integer not null default 1
    check (blind_level >= 1 and blind_level <= 8),
  add column if not exists hands_in_blind_level integer not null default 0
    check (hands_in_blind_level >= 0),
  add column if not exists blind_up_reason text null
    check (blind_up_reason in ('hands', 'elimination')),
  add column if not exists previous_blind_level integer null
    check (previous_blind_level >= 1 and previous_blind_level <= 8),
  add column if not exists blind_up_hand_number integer null
    check (blind_up_hand_number >= 1),
  add column if not exists is_final_turbo boolean not null default false,
  add column if not exists final_turbo_triggered_at timestamptz null;

-- 2. Immutable 8-level blind lookup helpers (Single Source of Truth in DB)
create or replace function private.get_blind_sb(p_level integer)
returns integer
language sql
immutable
set search_path = ''
as $fn$
  select (array[5, 10, 15, 25, 50, 80, 120, 200])[greatest(1, least(8, coalesce(p_level, 1)))];
$fn$;

create or replace function private.get_blind_bb(p_level integer)
returns integer
language sql
immutable
set search_path = ''
as $fn$
  select (array[10, 20, 30, 50, 100, 160, 240, 400])[greatest(1, least(8, coalesce(p_level, 1)))];
$fn$;

revoke all on function private.get_blind_sb(integer) from public, anon;
grant execute on function private.get_blind_sb(integer) to authenticated, service_role;

revoke all on function private.get_blind_bb(integer) from public, anon;
grant execute on function private.get_blind_bb(integer) to authenticated, service_role;

-- 3. private.track_ranked_player_action
CREATE OR REPLACE FUNCTION private.track_ranked_player_action()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_room public.rooms%rowtype;
  v_added integer := 0;
  v_aggressor_id uuid := null;
  v_is_forced boolean := false;
  v_bb integer := 10;
  v_is_preflop_jam boolean := false;
  v_max_opp_stack integer := 0;
  v_shove_eff_chips integer := 0;
  v_shove_bb numeric := 0;
  v_patch jsonb;
  v_pot_before integer := 0;
  v_prev_room_bet integer := 0;
  v_new_street_bet integer := 0;
  v_is_all_in boolean := false;
  v_tel_action text := null;
  v_tel_amount integer := 0;
  v_tel_ratio_pct integer := 0;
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

  v_added := greatest(0, coalesce(new.total_hand_bet, 0) - coalesce(old.total_hand_bet, 0));

  -- 0. Full 4-street telemetry capture for Step 4-1 (`public.hand_telemetry_events`)
  if v_room.street in ('preflop', 'flop', 'turn', 'river')
    and v_room.current_turn_seat is not null
    and new.seat_index = v_room.current_turn_seat
    and old.is_eliminated = false
    and old.is_folded = false then

    v_pot_before := greatest(0, coalesce(v_room.pot, 0));
    v_prev_room_bet := greatest(0, coalesce(v_room.current_bet, 0));

    if old.is_folded = false and new.is_folded = true then
      v_tel_action := 'fold';
      v_tel_amount := 0;
      v_is_all_in := false;
      v_tel_ratio_pct := 0;
    elsif v_added > 0 then
      v_new_street_bet := greatest(0, coalesce(old.current_bet, 0)) + v_added;
      v_is_all_in := (coalesce(new.is_all_in, false) = true or coalesce(new.chips, 0) = 0);
      v_tel_amount := v_added;
      v_tel_ratio_pct := case
        when v_pot_before > 0 then least(99999, round((v_added::numeric / v_pot_before::numeric) * 100)::integer)
        else 0
      end;

      if v_is_all_in then
        v_tel_action := 'all_in';
      elsif v_new_street_bet > v_prev_room_bet then
        v_tel_action := case when v_prev_room_bet = 0 then 'bet' else 'raise' end;
      else
        v_tel_action := 'call';
      end if;
    elsif old.has_acted = false
      and new.has_acted = true
      and new.is_folded = false
      and v_added = 0 then
      v_tel_action := 'check';
      v_tel_amount := 0;
      v_is_all_in := false;
      v_tel_ratio_pct := 0;
    end if;

    if v_tel_action is not null then
      insert into public.hand_telemetry_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        seat,
        action,
        amount,
        pot_before,
        pot_ratio_pct,
        is_all_in,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        new.seat_index,
        v_tel_action,
        v_tel_amount,
        v_pot_before,
        v_tel_ratio_pct,
        v_is_all_in,
        v_is_forced
      );
    end if;
  end if;

  -- 1. Existing Preflop action tracking in sealed `room_match_stats` (100% preserved)
  if v_room.street = 'preflop' then
    if v_room.current_turn_seat is not null
      and new.seat_index = v_room.current_turn_seat
      and old.is_eliminated = false
      and old.is_folded = false
      and new.total_hand_bet > old.total_hand_bet then
      if v_room.is_ranked = false or (new.is_bot = false and new.user_id is not null) then
        v_bb := private.get_blind_bb(coalesce(v_room.blind_level, 1));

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

  -- 2. Existing Turn/River active turn actions -> sealed `hand_action_events` (100% preserved)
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
$function$;

-- 4. public.execute_bot_turn
CREATE OR REPLACE FUNCTION public.execute_bot_turn(p_room_id uuid, p_expected_turn_player_id uuid, p_expected_hand_number integer, p_expected_street text, p_expected_version integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_actor public.players%rowtype;
  v_raiser public.players%rowtype;
  v_has_raiser boolean := false;
  v_hole_cards text[];
  v_ctx jsonb;
  v_strength numeric := 0.35;
  v_is_strong_draw boolean := false;
  v_is_flush_board boolean := false;
  v_is_connected_board boolean := false;
  v_wetness integer := 0;
  v_is_weak_pair boolean := false;
  v_is_monster boolean := false;
  v_persona text;
  v_eff numeric := 0.35;
  v_bb integer := 10;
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

  -- Priority #1 Preflop All-In Hard Guard variables
  v_is_preflop_allin_spot boolean := false;
  v_ai_current_bet integer := 0;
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
  v_allin_is_kk_plus boolean := false;
  v_preflop_allin_log text := null;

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
    or v_actor.is_all_in
    or coalesce(v_actor.chips, 0) <= 0 then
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

  v_persona := coalesce(
    v_actor.bot_persona,
    case v_actor.bot_style
      when 'tight' then 'tag'
      when 'aggressive' then 'shark'
      else 'regular'
    end
  );

  -- Bulletproof Hand 1+ big blind calculation (never 0 or NULL)
  v_bb := greatest(
    10,
    coalesce(
      private.get_blind_bb(coalesce(v_room.blind_level, 1)),
      10
    )
  );

  v_ai_current_bet := greatest(0, coalesce(v_actor.current_bet, 0));
  v_stack_bb := v_actor.chips::numeric / v_bb::numeric;
  v_to_call := greatest(0, coalesce(v_room.current_bet, 0) - v_ai_current_bet);
  v_call_amt := least(v_actor.chips, v_to_call);
  v_can_check := (v_to_call = 0);
  v_max_raise_to := v_ai_current_bet + v_actor.chips;
  v_raw_min_raise_to := case
    when coalesce(v_room.current_bet, 0) = 0 then v_bb
    else v_room.current_bet + greatest(coalesce(v_room.min_raise, v_bb), v_bb)
  end;
  v_min_raise_to := least(v_max_raise_to, v_raw_min_raise_to);
  v_can_raise := (v_actor.chips > v_to_call and v_max_raise_to > coalesce(v_room.current_bet, 0));
  v_pot_odds := v_call_amt::numeric / greatest(1, coalesce(v_room.pot, 0) + v_call_amt)::numeric;
  v_stack_ratio := v_call_amt::numeric / greatest(1, v_actor.chips)::numeric;

  -- ==========================================================================
  -- PRIORITY #1 HARD GUARD: Effective-BB Preflop All-In Defense Line
  --   Runs BEFORE `evaluate_bot_context`, `v_eff` random jitter, and ALL 4
  --   persona branches (`rookie`/`regular`/`tag`/`shark`).
  --   Activates ONLY when preflop AND facing:
  --     1) Raiser is `is_all_in = true` or `chips = 0`, OR
  --     2) Additional call amount >= 60% of AI remaining chips (Effective All-In), OR
  --     3) Massive preflop overbet/jam (`to_call >= 15 BB` & `current_bet >= 15 BB`), OR
  --     4) Another non-folded opponent is already all-in at/above `current_bet`.
  --   When rejected (`not v_should_call_allin`), `v_action` is locked to `'fold'`
  --   and ZERO persona or random-call code below is ever executed!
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
      (p.is_all_in or coalesce(p.chips, 0) = 0) desc,
      greatest(coalesce(p.total_hand_bet, 0), coalesce(p.current_bet, 0)) desc
    limit 1;

    v_has_raiser := found;

    v_is_preflop_allin_spot := (
      (v_has_raiser and (v_raiser.is_all_in = true or coalesce(v_raiser.chips, 0) = 0))
      or (v_actor.chips > 0 and v_stack_ratio >= 0.60)
      or (v_to_call >= v_bb * 15 and coalesce(v_room.current_bet, 0) >= v_bb * 15)
      or exists (
        select 1
        from public.players op
        where op.room_id = p_room_id
          and op.id <> v_actor.id
          and op.is_eliminated = false
          and op.is_folded = false
          and (op.is_all_in = true or coalesce(op.chips, 0) = 0)
          and op.current_bet >= coalesce(v_room.current_bet, 0)
      )
    );

    if v_is_preflop_allin_spot then
      -- Explicit denominator: `ai_remaining_chips + ai_current_bet` (Hand 1 BB 10 / 1000 = 1% -> strictly false!)
      v_ai_total_stack := greatest(1, v_actor.chips + v_ai_current_bet);
      v_raiser_total_bet := greatest(
        case
          when v_has_raiser then greatest(coalesce(v_raiser.total_hand_bet, 0), coalesce(v_raiser.current_bet, 0))
          else 0
        end,
        coalesce(v_room.current_bet, 0),
        v_to_call + v_ai_current_bet
      );
      v_effective_bb := round((least(v_ai_total_stack, v_raiser_total_bet)::numeric / v_bb::numeric), 2);
      if v_effective_bb <= 0 then
        v_effective_bb := round((v_ai_total_stack::numeric / v_bb::numeric), 2);
      end if;

      -- Pot-Committed Exception: strictly `ai_current_bet / (ai_remaining_chips + ai_current_bet) >= 0.50`
      v_is_pot_committed := (v_ai_current_bet::numeric / v_ai_total_stack::numeric) >= 0.50;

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
          or coalesce(op.chips, 0) = 0
          or op.current_bet >= coalesce(v_room.current_bet, 0)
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

      if not v_should_call_allin then
        -- Hard lock: immediate FOLD, ZERO persona/random logic can ever run!
        v_action := 'fold';
      else
        v_allin_is_kk_plus := (
          coalesce(cardinality(v_hole_cards), 0) = 2
          and private.card_rank_value(v_hole_cards[1]) = private.card_rank_value(v_hole_cards[2])
          and private.card_rank_value(v_hole_cards[1]) >= 13
        );

        if v_can_raise and (
          not coalesce(v_raiser.is_all_in, false)
          or (
            v_allin_is_kk_plus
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
      end if;

      -- 1-line verification log (Zero-Trust: strictly NO hole cards leaked!)
      v_preflop_allin_log := format(
        '[AI-PreflopAllIn] seat=%s hand=%s effectiveBB=%s potCommitted=%s multiway=%s farmingTriggered=%s decision=%s',
        v_actor.seat_index,
        v_room.hand_number,
        trim(to_char(v_effective_bb, 'FM999990.##')),
        v_is_pot_committed,
        v_is_multiway,
        v_is_shove_spammer,
        v_action
      );
      raise log '%', v_preflop_allin_log;
    end if;
  end if;

  -- ==========================================================================
  -- Normal 4-Persona Decision Engine (2~4BB Preflop Opens & ALL Post-Flop Play)
  --   Strictly SKIPPED whenever `v_is_preflop_allin_spot = true`!
  -- ==========================================================================
  if not v_is_preflop_allin_spot then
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

    v_dist_from_btn := ((v_actor.seat_index - v_room.dealer_seat) + 6) % 6;
    v_is_late_pos := (v_dist_from_btn = 0 or v_dist_from_btn = 5);
    v_was_aggressor := (v_room.last_aggressor_seat = v_actor.seat_index);

    v_raise_cap := case when v_persona = 'shark' then 3 else 2 end;
    v_bot_raise_allowed := v_can_raise and (coalesce(v_room.street_raise_count, 0) < v_raise_cap);
    v_eff := least(0.99, greatest(0.05, v_strength + (random() - 0.5) * 0.08));

    if v_persona = 'rookie' then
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
  end if;

  if v_action = 'raise' then
    if not v_can_raise then
      v_action := case when v_can_check then 'check' else 'call' end;
    else
      if v_target_bet >= v_ai_current_bet + floor(v_actor.chips * 0.76)::integer then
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
    v_added := v_target_bet - v_ai_current_bet;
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
    ) || case
      when v_preflop_allin_log is not null then jsonb_build_object('preflop_allin_log', v_preflop_allin_log)
      else '{}'::jsonb
    end;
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
    ) || case
      when v_preflop_allin_log is not null then jsonb_build_object('preflop_allin_log', v_preflop_allin_log)
      else '{}'::jsonb
    end;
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
    ) || case
      when v_preflop_allin_log is not null then jsonb_build_object('preflop_allin_log', v_preflop_allin_log)
      else '{}'::jsonb
    end;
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
  ) || case
    when v_preflop_allin_log is not null then jsonb_build_object('preflop_allin_log', v_preflop_allin_log)
    else '{}'::jsonb
  end;
end;
$function$;

-- 5. public.handle_turn_timeout
CREATE OR REPLACE FUNCTION public.handle_turn_timeout(p_room_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  -- Bot fallback safety: auto check/fold without Sit-Out status corruption
  if v_actor.is_bot then
    v_can_check := (v_actor.current_bet >= v_room.current_bet);
    v_action := case when v_can_check then 'check' else 'fold' end;
    v_new_timeouts := 0;
    v_new_sitting_out := false;
    v_action_text := v_actor.nickname || case when v_can_check then ' 체크' else ' 폴드' end;
  elsif v_actor.is_sitting_out then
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

  -- Transfer host ONLY to another active human (NEVER a bot!)
  v_host_user_id := v_room.host_user_id;
  if (not v_actor.is_bot and v_new_sitting_out and v_actor.user_id = v_room.host_user_id)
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
      and p.is_bot = false
      and p.user_id is not null
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.has_left = false
      and p.user_id <> v_room.host_user_id
    order by p.seat_index asc
    limit 1;

    if v_replacement_host_uid is not null then
      v_host_user_id := v_replacement_host_uid;
    end if;
  end if;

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

  v_bb := private.get_blind_bb(coalesce(v_room.blind_level, 1));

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
    street_raise_count = 0,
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
$function$;

-- 6. public.leave_online_room
CREATE OR REPLACE FUNCTION public.leave_online_room(p_room_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_player public.players%rowtype;
  v_remaining_humans integer;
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
    and is_bot = false
  for update;

  if not found then
    return jsonb_build_object('left', true, 'mode', 'not_member');
  end if;

  -- Official Ranked active playing match:
  --   * Already eliminated/forfeited spectator -> exit freely without penalty
  --   * Still alive -> must explicitly call `forfeit_ranked_match`
  if v_room.is_ranked = true and v_room.status = 'playing' then
    if v_player.is_eliminated = true
      or v_player.is_forfeited = true
      or v_player.finish_rank is not null
      or (v_player.chips <= 0 and v_player.total_hand_bet <= 0 and v_player.is_all_in = false) then
      return jsonb_build_object('left', true, 'mode', 'ranked_spectator_left');
    end if;

    raise exception 'USE_FORFEIT_RANKED_MATCH';
  end if;

  -- Branch A: Waiting Room -> delete leaving human; if 0 humans remain, close room cleanly
  if v_room.status = 'waiting' then
    delete from public.players
    where id = v_player.id;

    select count(*)
    into v_remaining_humans
    from public.players
    where room_id = p_room_id
      and is_bot = false
      and user_id is not null;

    if v_remaining_humans = 0 then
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
        and p.is_bot = false
        and p.user_id is not null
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

  if v_room.status <> 'playing' or v_room.game_mode <> 'online' then
    return jsonb_build_object('left', true, 'mode', 'noop');
  end if;

  -- Branch B: Friendly Online Playing Room (100% preserved existing behavior)
  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_host_user_id := v_room.host_user_id;

  update public.players
  set
    is_sitting_out = true,
    has_left = true
  where id = v_player.id;

  v_tko := public.check_and_finalize_forfeit_victory(p_room_id);
  if coalesce((v_tko->>'finished')::boolean, false) then
    return jsonb_build_object(
      'left', true,
      'mode', 'playing_forfeit_finished',
      'forfeit', v_tko
    );
  end if;

  if v_room.host_user_id = v_uid then
    select p.user_id
    into v_next_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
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

    v_bb := private.get_blind_bb(coalesce(v_room.blind_level, 1));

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
      street_raise_count = 0,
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
$function$;

-- 7. public.return_friendly_room_to_waiting
CREATE OR REPLACE FUNCTION public.return_friendly_room_to_waiting(p_room_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
    blind_level = 1,
    hands_in_blind_level = 0,
    blind_up_reason = null,
    previous_blind_level = null,
    blind_up_hand_number = null,
    is_final_turbo = false,
    final_turbo_triggered_at = null,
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
$function$;

-- 8. public.try_match_ranked_queue
CREATE OR REPLACE FUNCTION public.try_match_ranked_queue()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_max_ai integer := 5;
  v_bot_lp_cap integer := 1420;

  v_nick_pool text[] := array[
    '민수K', '체크레이즈', '리버장인', '한강샤크', '포켓에이스',
    '서초동불곰', '블라인드사냥', '올인직진', '슬로우플레이', '강남너트',
    '소주한잔', '새벽감성', '치킨매니아', '아아수혈', '퇴근후한판',
    '주말러너', '도파민충전', '콜스테이션', '플랍장인', '턴어그로',
    '체크백', '스퀴즈각', '포벳라이트', '밸류벳', '민트초코',
    '카페인중독', '노을빛', '바람돌이', '구름산책', '별빛야행',
    '성수동여우', '홍대야행', '여의도직장인', '판교개발자', '부산갈매기',
    '제주바람', '단풍잎', '겨울바다', '초코우유', '라떼한잔',
    'AceHunter', 'RiverFox', 'PocketNine', 'SeoulGrinder', 'NightOwl88',
    'ChipStacker', 'NutFlush', 'TurnShark', 'KickerKing', 'SlowRollX',
    'CheckCall', 'MiniRaise', 'DeepStack', 'ValueTown', 'SuitedConn',
    'FeltWalker', 'Polarized', 'ThinValue', 'SnapCall99', 'FoldEquity',
    'MidnightJJ', 'LuckyRiver', 'GreenFelt', 'ColdFourBet', 'SmallBall',
    'ButtonClick', 'OverBet77', 'BluffCatch'
  ];

  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_matches_created integer := 0;
  v_last_room_id uuid := null;
  v_last_room_code text := null;
  v_waiting_count integer := 0;
  v_loop_guard integer := 0;
  v_found_launchable boolean;

  v_anchor record;
  v_anchor_wait_sec integer;
  v_anchor_is_novice boolean;
  v_backfill_sec integer;
  v_lp_window integer;

  v_cand record;
  v_has_recent_rematch boolean;

  v_pod_uids uuid[];
  v_pod_nicks text[];
  v_pod_lps integer[];
  v_pod_games integer[];
  v_pod_count integer;

  v_human_uids uuid[];
  v_human_nicks text[];
  v_human_lps integer[];
  v_human_games integer[];
  v_human_count integer;

  v_ai_needed integer;
  v_all_novice boolean;
  v_human_avg_lp integer;

  v_used_nicks text[];
  v_bot_nick text;
  v_bot_lp integer;
  v_bot_persona text;
  v_bot_style text;
  v_bot_badge record;

  v_seat_is_bot boolean[];
  v_seat_uids uuid[];
  v_seat_nicks text[];
  v_seat_bot_lps integer[];
  v_seat_bot_personas text[];
  v_seat_bot_styles text[];
  v_seat_bot_badges text[];
  v_seat_bot_counts integer[];
  v_perm integer[];

  v_code text;
  v_attempt integer;
  v_i integer;
  v_idx integer;
  v_room_id uuid;
  v_host_uid uuid;
  v_inserted_pids uuid[];
  v_inserted_uids uuid[];
  v_inserted_pid uuid;
  v_seat integer;
  v_chips integer;
  v_bet integer;
  v_deck text[];
  v_pos integer;
  v_remaining text[];
begin
  -- Serialize all concurrent matchmaking attempts transaction-wide (zero duplicate rooms)
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('holdem_ranked_queue_match'));

  -- 1. Evict truly abandoned ghost entries (> 45s without heartbeat; safely exceeds 23s max backfill
  --    so background browser tab throttling NEVER cancels an active waiting player!)
  delete from public.ranked_queue
  where status = 'waiting'
    and last_seen_at < now() - interval '45 seconds';

  -- 2. Defense-in-depth: remove waiting entries already bound to an active unfinished ranked room
  delete from public.ranked_queue q
  where q.status = 'waiting'
    and exists (
      select 1
      from public.players p
      join public.rooms r on r.id = p.room_id
      where p.user_id = q.user_id
        and p.is_bot = false
        and r.is_ranked = true
        and r.status in ('waiting', 'playing')
        and p.is_eliminated = false
        and p.is_forfeited = false
        and p.finish_rank is null
        and (
          r.status = 'waiting'
          or p.chips > 0
          or p.total_hand_bet > 0
          or p.is_all_in = true
        )
    );

  -- 3. Iteratively launch ALL eligible 6-Max rooms (bounded to 10 rooms per call).
  --    Scans waiting players in `joined_at ASC` order so if Player A is still waiting
  --    for their backfill timer while Player B (a recent opponent) has already reached
  --    B's own backfill timer (or formed a 6-human pod), B launches immediately into
  --    a separate room without blocking or cancelling A!
  while v_loop_guard < 10 loop
    v_loop_guard := v_loop_guard + 1;
    v_found_launchable := false;
    v_human_uids := null;
    v_human_nicks := null;
    v_human_lps := null;
    v_human_games := null;
    v_human_count := 0;

    for v_anchor in
      select
        q.user_id,
        q.nickname,
        q.lp,
        q.joined_at,
        coalesce(pp.games_played, 0) as games_played
      from public.ranked_queue q
      left join public.player_profiles pp on pp.user_id = q.user_id
      where q.status = 'waiting'
      order by q.joined_at asc, q.user_id asc
    loop
      v_anchor_wait_sec := greatest(0, floor(extract(epoch from (now() - v_anchor.joined_at)))::integer);
      v_anchor_is_novice := (v_anchor.games_played < 3);

      -- Per-session deterministic random jitter in [15, 23] seconds
      v_backfill_sec := 15 + (
        abs(
          pg_catalog.hashtext(
            v_anchor.user_id::text || ':' || to_char(v_anchor.joined_at, 'YYYYMMDDHH24MISSMS')
          )::bigint
        ) % 9
      )::integer;

      if v_anchor_wait_sec < 8 then
        v_lp_window := 100;
      elsif v_anchor_wait_sec < 14 then
        v_lp_window := 250;
      else
        v_lp_window := null;
      end if;

      -- Build pairwise non-rematch compatible pod around `v_anchor` (up to 6 humans).
      -- Recent opponents (within 10 minutes) are simply skipped for THIS room and stay
      -- untouched in `ranked_queue` so they launch cleanly in their own separate room!
      v_pod_uids := array[v_anchor.user_id];
      v_pod_nicks := array[v_anchor.nickname];
      v_pod_lps := array[v_anchor.lp];
      v_pod_games := array[v_anchor.games_played];

      for v_cand in
        select
          q.user_id,
          q.nickname,
          q.lp,
          coalesce(pp.games_played, 0) as games_played
        from public.ranked_queue q
        left join public.player_profiles pp on pp.user_id = q.user_id
        where q.status = 'waiting'
          and q.user_id <> v_anchor.user_id
          and (
            v_lp_window is null
            or abs(q.lp - v_anchor.lp) <= v_lp_window
            or (v_anchor_is_novice and v_anchor_wait_sec < 8 and q.lp between 950 and 1050)
          )
        order by
          case
            when v_anchor_is_novice and (coalesce(pp.games_played, 0) < 3 or q.lp between 950 and 1050) then 0
            else 1
          end asc,
          abs(q.lp - v_anchor.lp) asc,
          q.joined_at asc,
          q.user_id asc
      loop
        exit when array_length(v_pod_uids, 1) >= 6;

        select exists (
          select 1
          from unnest(v_pod_uids) as existing_uid
          where private.had_recent_ranked_match_together(existing_uid, v_cand.user_id)
        ) into v_has_recent_rematch;

        if not v_has_recent_rematch then
          v_pod_uids := array_append(v_pod_uids, v_cand.user_id);
          v_pod_nicks := array_append(v_pod_nicks, v_cand.nickname);
          v_pod_lps := array_append(v_pod_lps, v_cand.lp);
          v_pod_games := array_append(v_pod_games, v_cand.games_played);
        end if;
      end loop;

      v_pod_count := coalesce(array_length(v_pod_uids, 1), 0);

      -- Launch if EITHER:
      --   A) 6 pairwise-clean real humans gathered (immediate launch, 0 AI), OR
      --   B) This anchor reached its own jittered backfill timer (15~23s) -> launch with AI backfill!
      if v_pod_count >= 6 or v_anchor_wait_sec >= v_backfill_sec then
        v_human_uids := v_pod_uids;
        v_human_nicks := v_pod_nicks;
        v_human_lps := v_pod_lps;
        v_human_games := v_pod_games;
        v_human_count := v_pod_count;
        v_found_launchable := true;
        exit;
      end if;
    end loop;

    exit when not v_found_launchable or v_human_count < 1;

    v_ai_needed := least(v_max_ai, greatest(0, 6 - v_human_count));
    exit when (v_human_count + v_ai_needed) < 6;

    -- Compute human average LP & novice room flag for ranked AI calibration
    select
      round(avg(u.lp))::integer,
      bool_and(u.gp < 3)
    into v_human_avg_lp, v_all_novice
    from unnest(v_human_lps, v_human_games) as u(lp, gp);

    v_human_avg_lp := coalesce(v_human_avg_lp, 1000);
    v_all_novice := coalesce(v_all_novice, false);

    -- Build 6-seat staging arrays (humans + ranked AI backfill)
    v_seat_is_bot := '{}'::boolean[];
    v_seat_uids := '{}'::uuid[];
    v_seat_nicks := '{}'::text[];
    v_seat_bot_lps := '{}'::integer[];
    v_seat_bot_personas := '{}'::text[];
    v_seat_bot_styles := '{}'::text[];
    v_seat_bot_badges := '{}'::text[];
    v_seat_bot_counts := '{}'::integer[];
    v_used_nicks := coalesce(v_human_nicks, '{}'::text[]);

    for v_i in 1..v_human_count loop
      v_seat_is_bot := array_append(v_seat_is_bot, false);
      v_seat_uids := array_append(v_seat_uids, v_human_uids[v_i]);
      v_seat_nicks := array_append(v_seat_nicks, v_human_nicks[v_i]);
      v_seat_bot_lps := array_append(v_seat_bot_lps, null);
      v_seat_bot_personas := array_append(v_seat_bot_personas, null);
      v_seat_bot_styles := array_append(v_seat_bot_styles, null);
      v_seat_bot_badges := array_append(v_seat_bot_badges, null);
      v_seat_bot_counts := array_append(v_seat_bot_counts, null);
    end loop;

    for v_i in 1..v_ai_needed loop
      select candidate
      into v_bot_nick
      from unnest(v_nick_pool) as candidate
      where not (lower(candidate) = any(
        select lower(u) from unnest(v_used_nicks) as u
      ))
      order by pg_catalog.random()
      limit 1;

      if v_bot_nick is null then
        v_bot_nick := 'Player' || (100 + floor(random() * 899)::integer)::text;
      end if;
      v_used_nicks := array_append(v_used_nicks, v_bot_nick);

      if v_all_novice then
        v_bot_lp := 950 + floor(random() * 91)::integer;
      elsif v_human_avg_lp > 1400 then
        v_bot_lp := 1380 + floor(random() * greatest(1, (v_bot_lp_cap - 1380 + 1)))::integer;
      else
        v_bot_lp := v_human_avg_lp + floor(random() * 161)::integer - 80;
      end if;
      v_bot_lp := least(v_bot_lp_cap, greatest(850, v_bot_lp));

      if v_human_avg_lp >= 1400 or v_bot_lp >= 1380 then
        v_bot_persona := 'shark';
        v_bot_style := 'aggressive';
      elsif v_bot_lp >= 1250 then
        v_bot_persona := 'tag';
        v_bot_style := 'tight';
      elsif v_bot_lp >= 1021 then
        v_bot_persona := 'regular';
        v_bot_style := 'balanced';
      else
        v_bot_persona := 'rookie';
        v_bot_style := 'balanced';
      end if;

      select b.badge_id, b.badge_count
      into v_bot_badge
      from private.pick_ranked_bot_badge(v_bot_persona) b;

      v_seat_is_bot := array_append(v_seat_is_bot, true);
      v_seat_uids := array_append(v_seat_uids, null);
      v_seat_nicks := array_append(v_seat_nicks, v_bot_nick);
      v_seat_bot_lps := array_append(v_seat_bot_lps, v_bot_lp);
      v_seat_bot_personas := array_append(v_seat_bot_personas, v_bot_persona);
      v_seat_bot_styles := array_append(v_seat_bot_styles, v_bot_style);
      v_seat_bot_badges := array_append(v_seat_bot_badges, v_bot_badge.badge_id);
      v_seat_bot_counts := array_append(v_seat_bot_counts, v_bot_badge.badge_count);
    end loop;

    -- Explicit random seat shuffle across seats 0..5 (`ORDER BY random()`)
    select array_agg(s order by pg_catalog.random())
    into v_perm
    from generate_series(1, 6) as s;

    v_host_uid := v_human_uids[1];

    v_code := null;
    for v_attempt in 1..15 loop
      v_code := '';
      for v_i in 1..6 loop
        v_code := v_code || substr(v_alphabet, 1 + floor(random() * length(v_alphabet))::integer, 1);
      end loop;
      exit when not exists (select 1 from public.rooms where code = v_code);
      v_code := null;
    end loop;

    if v_code is null then
      raise exception 'ROOM_CODE_GENERATION_FAILED';
    end if;

    insert into public.rooms (
      code,
      host_user_id,
      game_mode,
      is_ranked,
      status,
      hand_number,
      blind_level,
      hands_in_blind_level,
      blind_up_reason,
      previous_blind_level,
      blind_up_hand_number,
      is_final_turbo,
      final_turbo_triggered_at,
      valid_hand_count,
      street,
      pot,
      current_bet,
      min_raise,
      dealer_seat,
      current_turn_seat,
      last_aggressor_seat,
      last_action_text,
      community_cards,
      turn_timer_seconds,
      turn_deadline_at,
      solo_active_hands,
      finish_reason,
      street_raise_count,
      all_in_before_river,
      version
    )
    values (
      v_code,
      v_host_uid,
      'online',
      true,
      'playing',
      1,
      1,
      1,
      null,
      null,
      null,
      false,
      null,
      0,
      'preflop',
      15,
      10,
      10,
      0,
      3,
      2,
      '6인 공식 랭크전 시작 · 핸드 #1 (블라인드 5/10)',
      '{}'::text[],
      25,
      now() + interval '25 seconds',
      0,
      null,
      0,
      false,
      1
    )
    returning id into v_room_id;

    v_inserted_pids := '{}'::uuid[];
    v_inserted_uids := '{}'::uuid[];

    for v_i in 1..6 loop
      v_seat := v_i - 1;
      v_idx := v_perm[v_i];

      if v_seat = 1 then
        v_bet := 5;
        v_chips := 995;
      elsif v_seat = 2 then
        v_bet := 10;
        v_chips := 990;
      else
        v_bet := 0;
        v_chips := 1000;
      end if;

      insert into public.players (
        room_id,
        user_id,
        nickname,
        seat_index,
        chips,
        hand_start_chips,
        current_bet,
        total_hand_bet,
        is_folded,
        is_all_in,
        has_acted,
        is_eliminated,
        finish_rank,
        consecutive_timeouts,
        is_sitting_out,
        has_left,
        is_bot,
        bot_style,
        bot_lp,
        bot_persona,
        bot_badge_id,
        bot_badge_count
      )
      values (
        v_room_id,
        v_seat_uids[v_idx],
        v_seat_nicks[v_idx],
        v_seat,
        v_chips,
        1000,
        v_bet,
        v_bet,
        false,
        false,
        false,
        false,
        null,
        0,
        false,
        false,
        v_seat_is_bot[v_idx],
        v_seat_bot_styles[v_idx],
        v_seat_bot_lps[v_idx],
        v_seat_bot_personas[v_idx],
        v_seat_bot_badges[v_idx],
        v_seat_bot_counts[v_idx]
      )
      returning id into v_inserted_pid;

      v_inserted_pids := array_append(v_inserted_pids, v_inserted_pid);
      v_inserted_uids := array_append(v_inserted_uids, v_seat_uids[v_idx]);
    end loop;

    select array_agg(r || s order by gen_random_uuid())
    into v_deck
    from unnest(array['2','3','4','5','6','7','8','9','T','J','Q','K','A']) as r
    cross join unnest(array['s','h','d','c']) as s;

    v_pos := 1;
    for v_i in 1..6 loop
      insert into public.player_hole_cards (
        room_id,
        hand_number,
        player_id,
        user_id,
        cards,
        is_revealed
      )
      values (
        v_room_id,
        1,
        v_inserted_pids[v_i],
        v_inserted_uids[v_i],
        array[v_deck[v_pos], v_deck[v_pos + 1]],
        false
      )
      on conflict (room_id, hand_number, player_id) do nothing;

      v_pos := v_pos + 2;
    end loop;

    v_remaining := coalesce(v_deck[v_pos:52], '{}'::text[]);

    insert into public.hand_decks (
      room_id,
      hand_number,
      deck
    )
    values (
      v_room_id,
      1,
      v_remaining
    );

    -- Mark ONLY the players placed into this room as matched; all other waiting players
    -- (including skipped recent opponents) remain `status = 'waiting'` for their own room!
    update public.ranked_queue
    set
      status = 'matched',
      matched_room_id = v_room_id,
      last_seen_at = now()
    where user_id = any(v_human_uids);

    v_matches_created := v_matches_created + 1;
    v_last_room_id := v_room_id;
    v_last_room_code := v_code;
  end loop;

  select count(*)
  into v_waiting_count
  from public.ranked_queue
  where status = 'waiting';

  if v_matches_created > 0 then
    return jsonb_build_object(
      'matched', true,
      'matches_created', v_matches_created,
      'room_id', v_last_room_id,
      'room_code', v_last_room_code,
      'waiting_count', v_waiting_count,
      'player_count', 6
    );
  end if;

  return jsonb_build_object(
    'matched', false,
    'waiting_count', v_waiting_count
  );
end;
$function$;

-- 9. public.commit_game_state
CREATE OR REPLACE FUNCTION public.commit_game_state(p_room_id uuid, p_expected_version integer, p_room_patch jsonb, p_players_patch jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_room public.rooms%rowtype;
  v_new_version integer;
  v_next_hand_number integer;
  v_next_status text;
  v_next_street text;
  v_next_current_bet integer;
  v_next_turn_seat integer;
  v_next_turn_sitting_out boolean := false;
  v_next_deadline timestamptz := null;
  v_active_count integer := 0;
  v_contender_count integer := 0;
  v_next_solo_hands integer;
  v_next_finish_reason text;
  v_next_raise_count integer;
  v_next_all_in_before_river boolean;
  v_next_blind_level integer;
  v_next_hands_in_blind_level integer;
  v_next_blind_up_reason text;
  v_next_previous_blind_level integer;
  v_next_blind_up_hand_number integer;
  v_next_is_final_turbo boolean;
  v_next_final_turbo_at timestamptz;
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

  if p_room_patch ? '_expected_hand_number'
    and v_room.hand_number <> (p_room_patch->>'_expected_hand_number')::integer then
    raise exception 'STALE_HAND_STATE';
  end if;

  if p_room_patch ? '_expected_street'
    and v_room.street <> (p_room_patch->>'_expected_street') then
    raise exception 'STALE_STREET_STATE';
  end if;

  if coalesce((p_room_patch->>'_require_my_turn')::boolean, false) then
    if v_room.status <> 'playing'
      or v_room.street = 'showdown'
      or v_room.current_turn_seat is null
      or not exists (
        select 1
        from public.players p
        where p.room_id = p_room_id
          and p.user_id = v_uid
          and p.seat_index = v_room.current_turn_seat
          and p.is_eliminated = false
          and p.is_folded = false
          and p.is_all_in = false
      ) then
      raise exception 'NOT_YOUR_TURN';
    end if;
  end if;

  v_new_version := v_room.version + 1;
  v_next_hand_number := coalesce((p_room_patch->>'hand_number')::integer, v_room.hand_number);
  v_next_status := coalesce(p_room_patch->>'status', v_room.status);
  v_next_street := coalesce(p_room_patch->>'street', v_room.street);
  v_next_current_bet := coalesce((p_room_patch->>'current_bet')::integer, v_room.current_bet);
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
  v_next_blind_level := greatest(1, least(8, coalesce((p_room_patch->>'blind_level')::integer, v_room.blind_level, 1)));
  v_next_hands_in_blind_level := greatest(0, coalesce((p_room_patch->>'hands_in_blind_level')::integer, v_room.hands_in_blind_level, 0));
  v_next_blind_up_reason := case
    when p_room_patch ? 'blind_up_reason' then
      case when p_room_patch->>'blind_up_reason' in ('hands', 'elimination') then p_room_patch->>'blind_up_reason' else null end
    else v_room.blind_up_reason
  end;
  v_next_previous_blind_level := case
    when p_room_patch ? 'previous_blind_level' then
      case when p_room_patch->>'previous_blind_level' is null then null else greatest(1, least(8, (p_room_patch->>'previous_blind_level')::integer)) end
    else v_room.previous_blind_level
  end;
  v_next_blind_up_hand_number := case
    when p_room_patch ? 'blind_up_hand_number' then
      case when p_room_patch->>'blind_up_hand_number' is null then null else (p_room_patch->>'blind_up_hand_number')::integer end
    else v_room.blind_up_hand_number
  end;
  v_next_is_final_turbo := case
    when p_room_patch ? 'is_final_turbo' then coalesce((p_room_patch->>'is_final_turbo')::boolean, false)
    else coalesce(v_room.is_final_turbo, false)
  end;
  v_next_final_turbo_at := case
    when p_room_patch ? 'final_turbo_triggered_at' then
      case when p_room_patch->>'final_turbo_triggered_at' is null then null else (p_room_patch->>'final_turbo_triggered_at')::timestamptz end
    else v_room.final_turbo_triggered_at
  end;

  if v_next_hand_number <> v_room.hand_number
    or v_next_street <> v_room.street
    or v_next_status <> 'playing' then
    v_next_raise_count := 0;
  elsif v_next_current_bet > v_room.current_bet then
    v_next_raise_count := coalesce(v_room.street_raise_count, 0) + 1;
  else
    v_next_raise_count := coalesce(v_room.street_raise_count, 0);
  end if;

  select count(*)
  into v_contender_count
  from public.players p
  where p.room_id = p_room_id
    and p.is_eliminated = false
    and p.is_folded = false;

  if v_next_hand_number <> v_room.hand_number or v_next_status <> 'playing' then
    v_next_all_in_before_river := false;
  elsif v_room.street in ('preflop', 'flop', 'turn')
    and v_next_street = 'showdown'
    and v_contender_count >= 2
    and coalesce(cardinality(v_room.community_cards), 0) < 5 then
    v_next_all_in_before_river := true;
  else
    v_next_all_in_before_river := coalesce(v_room.all_in_before_river, false);
  end if;

  if v_room.status <> 'playing' and v_next_status = 'playing' then
    update public.players
    set
      consecutive_timeouts = 0,
      is_sitting_out = false,
      has_left = false,
      newly_unlocked_badges = '{}'::text[],
      earned_god_eye_ticket = false,
      god_eye_ticket_capped = false
    where room_id = p_room_id;
    v_next_solo_hands := 0;
    v_next_finish_reason := null;
    v_next_raise_count := 0;
    v_next_all_in_before_river := false;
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
    blind_level = v_next_blind_level,
    hands_in_blind_level = v_next_hands_in_blind_level,
    blind_up_reason = v_next_blind_up_reason,
    previous_blind_level = v_next_previous_blind_level,
    blind_up_hand_number = v_next_blind_up_hand_number,
    is_final_turbo = v_next_is_final_turbo,
    final_turbo_triggered_at = v_next_final_turbo_at,
    street = v_next_street,
    pot = coalesce((p_room_patch->>'pot')::integer, pot),
    current_bet = v_next_current_bet,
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
    street_raise_count = v_next_raise_count,
    all_in_before_river = v_next_all_in_before_river,
    version = v_new_version,
    updated_at = pg_catalog.now()
  where id = p_room_id;

  if v_room.game_mode = 'online'
    and v_room.status = 'playing'
    and v_next_status = 'playing'
    and v_next_hand_number > v_room.hand_number then
    perform public.check_and_finalize_forfeit_victory(p_room_id);
  end if;

  return v_new_version;
end;
$function$;

-- 10. public.settle_online_hand
CREATE OR REPLACE FUNCTION public.settle_online_hand(p_room_id uuid, p_hand_number integer, p_settlement_type text, p_total_returns jsonb, p_result_json jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  v_prev_blind_level integer := 1;
  v_next_blind_level integer := 1;
  v_next_hands_in_level integer := 0;
  v_next_blind_up_reason text := null;
  v_next_previous_blind_level integer := null;
  v_next_blind_up_hand integer := null;
  v_next_is_final_turbo boolean := false;
  v_next_final_turbo_at timestamptz := null;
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

  v_bb := private.get_blind_bb(coalesce(v_room.blind_level, 1));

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

  -- Blind-Up on Elimination (max +1 level/hand, reset hand count to 0) + Final Turbo (3+ -> 2 survivors)
  v_prev_blind_level := greatest(1, least(8, coalesce(v_room.blind_level, 1)));
  v_next_blind_level := v_prev_blind_level;
  v_next_hands_in_level := coalesce(v_room.hands_in_blind_level, 1);
  v_next_blind_up_reason := v_room.blind_up_reason;
  v_next_previous_blind_level := v_room.previous_blind_level;
  v_next_blind_up_hand := v_room.blind_up_hand_number;
  v_next_is_final_turbo := coalesce(v_room.is_final_turbo, false);
  v_next_final_turbo_at := v_room.final_turbo_triggered_at;

  if v_next_status = 'playing' and v_idx > 0 and v_survivor_count >= 2 then
    if not (v_room.blind_up_reason = 'elimination' and v_room.blind_up_hand_number = p_hand_number) then
      v_next_blind_level := least(8, v_prev_blind_level + 1);
      v_next_hands_in_level := 0;
      if v_next_blind_level > v_prev_blind_level then
        v_next_blind_up_reason := 'elimination';
        v_next_previous_blind_level := v_prev_blind_level;
        v_next_blind_up_hand := p_hand_number;
      end if;
    end if;

    if v_survivor_count = 2 then
      if not v_next_is_final_turbo and (v_survivor_count + v_idx) >= 3 then
        v_next_final_turbo_at := now();
      end if;
      v_next_is_final_turbo := true;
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
    blind_level = v_next_blind_level,
    hands_in_blind_level = v_next_hands_in_level,
    blind_up_reason = v_next_blind_up_reason,
    previous_blind_level = v_next_previous_blind_level,
    blind_up_hand_number = v_next_blind_up_hand,
    is_final_turbo = v_next_is_final_turbo,
    final_turbo_triggered_at = v_next_final_turbo_at,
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
$function$;

-- 11. public.forfeit_ranked_match
CREATE OR REPLACE FUNCTION public.forfeit_ranked_match(p_room_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_player public.players%rowtype;
  v_alive_count integer := 0;
  v_forfeit_rank integer := 1;
  v_lp_res jsonb;
  v_zero_end jsonb;
  v_remaining_survivors integer := 0;
  v_sole_winner public.players%rowtype;
  v_host_user_id uuid;
  v_next_host_uid uuid;
  v_has_room_timer boolean;
  v_contender_count integer := 0;
  v_actionable_count integer := 0;
  v_next_actor public.players%rowtype;
  v_next_deadline timestamptz;
  v_next_street text;
  v_street_label text;
  v_bb integer;
  v_prev_blind_level integer := 1;
  v_next_blind_level integer := 1;
  v_next_hands_in_level integer := 0;
  v_next_blind_up_reason text := null;
  v_next_previous_blind_level integer := null;
  v_next_blind_up_hand integer := null;
  v_next_is_final_turbo boolean := false;
  v_next_final_turbo_at timestamptz := null;
  v_action_text text;
  v_existing_cooldown timestamptz := null;
  v_existing_early_1h integer := 0;
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if p_room_id is null then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  -- Lock room row FOR UPDATE to serialize concurrent forfeits, hand settlements & bot turns
  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  if v_room.game_mode <> 'online' or v_room.is_ranked <> true then
    raise exception 'NOT_RANKED_ROOM';
  end if;

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
    and is_bot = false
  for update;

  if not found then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  -- Strict idempotency: already settled, already forfeited, already naturally busted, or room finished
  if v_player.lp_settled = true
    or v_player.is_forfeited = true
    or v_player.is_eliminated = true
    or v_player.finish_rank is not null
    or v_room.status = 'finished' then
    delete from public.ranked_queue
    where user_id = v_uid
      and matched_room_id = p_room_id
      and status = 'matched';

    select
      case
        when pp.ranked_cooldown_until is not null and pp.ranked_cooldown_until > v_now
          then pp.ranked_cooldown_until
        else null
      end
    into v_existing_cooldown
    from public.player_profiles pp
    where pp.user_id = v_uid;

    select count(*)::integer
    into v_existing_early_1h
    from public.ranked_forfeit_logs rfl
    where rfl.user_id = v_uid
      and rfl.is_early_forfeit = true
      and rfl.created_at >= v_now - interval '1 hour';

    return jsonb_build_object(
      'forfeited', true,
      'already_settled', true,
      'room_id', p_room_id,
      'room_finished', (v_room.status = 'finished'),
      'final_rank', v_player.finish_rank,
      'finish_rank', v_player.finish_rank,
      'lp_before', v_player.lp_before,
      'lp_base_delta', v_player.lp_base_delta,
      'lp_elo_delta', v_player.lp_elo_delta,
      'lp_shield_applied', coalesce(v_player.lp_shield_applied, false),
      'lp_delta', v_player.lp_delta,
      'lp_after', v_player.lp_after,
      'applied_lp_delta', v_player.lp_delta,
      'new_lp', v_player.lp_after,
      'hit_lp_floor', (not coalesce(v_player.lp_shield_applied, false)) and coalesce(v_player.lp_after, 1000) <= 800,
      'is_early_forfeit', false,
      'early_forfeit_warning', false,
      'early_forfeit_count_1h', v_existing_early_1h,
      'cooldown_until', v_existing_cooldown,
      'cooldown_minutes', case
        when v_existing_cooldown is not null
          then greatest(1, ceil(extract(epoch from (v_existing_cooldown - v_now)) / 60.0)::integer)
        else 0
      end
    );
  end if;

  -- Count all currently alive players (humans + AI) -> caller receives current worst rank
  select count(*)
  into v_alive_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_forfeited = false
    and finish_rank is null
    and (
      v_room.status = 'waiting'
      or chips > 0
      or total_hand_bet > 0
      or is_all_in = true
    );

  v_forfeit_rank := greatest(1, v_alive_count);

  -- Atomically assign worst alive rank, settle defended LP + early-forfeit cooldown
  v_lp_res := private.settle_forfeited_ranked_player_lp(p_room_id, v_player.id, v_forfeit_rank);

  -- Immediately check 0 surviving humans -> finish room immediately without ghost AI hands!
  v_zero_end := public.check_and_finalize_ranked_zero_human_end(p_room_id, 'forfeit_leave');
  if coalesce((v_zero_end->>'finished')::boolean, false) then
    return v_lp_res || jsonb_build_object(
      'forfeited', true,
      'room_id', p_room_id,
      'room_finished', true,
      'finish_rank', (v_lp_res->>'final_rank')::integer
    );
  end if;

  -- Check if only 1 total survivor remains in the match
  select count(*)
  into v_remaining_survivors
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_forfeited = false
    and finish_rank is null
    and (
      v_room.status = 'waiting'
      or chips > 0
      or total_hand_bet > 0
      or is_all_in = true
    );

  if v_remaining_survivors <= 1 then
    select * into v_sole_winner
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_forfeited = false
      and finish_rank is null
    order by chips desc, seat_index asc
    limit 1
    for update;

    if found then
      update public.players
      set
        chips = chips + greatest(coalesce(v_room.pot, 0), 0),
        current_bet = 0,
        total_hand_bet = 0,
        is_folded = false,
        is_all_in = false,
        is_eliminated = false,
        finish_rank = 1
      where id = v_sole_winner.id;
    end if;

    update public.players
    set
      current_bet = 0,
      total_hand_bet = 0
    where room_id = p_room_id
      and (current_bet <> 0 or total_hand_bet <> 0);

    update public.rooms
    set
      host_user_id = coalesce(v_sole_winner.user_id, v_room.host_user_id),
      status = 'finished',
      street = 'showdown',
      pot = 0,
      current_bet = 0,
      current_turn_seat = null,
      turn_deadline_at = null,
      finish_reason = 'forfeit_leave',
      last_action_text = coalesce(v_sole_winner.nickname || ' 기권승! (상대 기권)', '공식 랭크전이 종료되었습니다.'),
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    perform public.settle_ranked_room_lp(p_room_id);

    return v_lp_res || jsonb_build_object(
      'forfeited', true,
      'room_id', p_room_id,
      'room_finished', true,
      'finish_rank', (v_lp_res->>'final_rank')::integer
    );
  end if;

  -- Multi-human match continues (>= 1 surviving human AND >= 2 total survivors)
  v_host_user_id := v_room.host_user_id;
  if v_room.host_user_id = v_uid then
    select p.user_id
    into v_next_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.is_eliminated = false
      and p.is_forfeited = false
      and p.user_id <> v_uid
    order by
      case when p.is_sitting_out = false and p.has_left = false then 0 else 1 end asc,
      p.seat_index asc
    limit 1;

    if v_next_host_uid is not null then
      v_host_user_id := v_next_host_uid;
    end if;
  end if;

  -- Apply elimination instant blind-up & Final Turbo trigger when a forfeit removes a survivor while >= 2 remain
  v_prev_blind_level := greatest(1, least(8, coalesce(v_room.blind_level, 1)));
  v_next_blind_level := v_prev_blind_level;
  v_next_hands_in_level := coalesce(v_room.hands_in_blind_level, 1);
  v_next_blind_up_reason := v_room.blind_up_reason;
  v_next_previous_blind_level := v_room.previous_blind_level;
  v_next_blind_up_hand := v_room.blind_up_hand_number;
  v_next_is_final_turbo := coalesce(v_room.is_final_turbo, false);
  v_next_final_turbo_at := v_room.final_turbo_triggered_at;

  if v_room.status = 'playing' and v_remaining_survivors >= 2 then
    if not (v_room.blind_up_reason = 'elimination' and v_room.blind_up_hand_number = greatest(1, v_room.hand_number)) then
      v_next_blind_level := least(8, v_prev_blind_level + 1);
      v_next_hands_in_level := 0;
      if v_next_blind_level > v_prev_blind_level then
        v_next_blind_up_reason := 'elimination';
        v_next_previous_blind_level := v_prev_blind_level;
        v_next_blind_up_hand := greatest(1, v_room.hand_number);
      end if;
    end if;

    if v_remaining_survivors = 2 then
      if not v_next_is_final_turbo and v_alive_count >= 3 then
        v_next_final_turbo_at := v_now;
      end if;
      v_next_is_final_turbo := true;
    end if;

    update public.rooms
    set
      blind_level = v_next_blind_level,
      hands_in_blind_level = v_next_hands_in_level,
      blind_up_reason = v_next_blind_up_reason,
      previous_blind_level = v_next_previous_blind_level,
      blind_up_hand_number = v_next_blind_up_hand,
      is_final_turbo = v_next_is_final_turbo,
      final_turbo_triggered_at = v_next_final_turbo_at
    where id = p_room_id;
  end if;

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_action_text := v_player.nickname || ' 기권 (' || v_forfeit_rank::text || '위 확정)';

  if v_room.status = 'playing' then
    select count(*)
    into v_contender_count
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false;

    if v_room.street <> 'showdown' and v_contender_count <= 1 then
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

    elsif v_room.street <> 'showdown' and v_room.current_turn_seat = v_player.seat_index then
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
      else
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
        else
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

          v_bb := private.get_blind_bb(v_prev_blind_level);

          update public.players
          set
            current_bet = 0,
            has_acted = false
          where room_id = p_room_id
            and is_eliminated = false;

          if v_remaining_survivors = 2 then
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
            street_raise_count = 0,
            current_turn_seat = v_next_actor.seat_index,
            turn_deadline_at = v_next_deadline,
            last_action_text = v_action_text || ' · ' || v_street_label || ' 진행',
            version = version + 1,
            updated_at = now()
          where id = p_room_id;

          perform public.deal_community_cards(p_room_id, v_next_street);
        end if;
      end if;

    elsif v_room.street = 'showdown' and v_room.pot > 0 and v_contender_count = 0 then
      update public.players
      set
        chips = chips + total_hand_bet,
        current_bet = 0,
        total_hand_bet = 0
      where room_id = p_room_id
        and is_eliminated = false
        and is_forfeited = false;

      update public.players
      set
        current_bet = 0,
        total_hand_bet = 0
      where room_id = p_room_id
        and (current_bet <> 0 or total_hand_bet <> 0);

      update public.rooms
      set
        host_user_id = v_host_user_id,
        pot = 0,
        current_bet = 0,
        current_turn_seat = null,
        turn_deadline_at = null,
        last_action_text = v_action_text,
        version = version + 1,
        updated_at = now()
      where id = p_room_id;

    else
      update public.rooms
      set
        host_user_id = v_host_user_id,
        last_action_text = v_action_text,
        version = version + 1,
        updated_at = now()
      where id = p_room_id;
    end if;
  end if;

  return v_lp_res || jsonb_build_object(
    'forfeited', true,
    'room_id', p_room_id,
    'room_finished', false,
    'finish_rank', (v_lp_res->>'final_rank')::integer
  );
end;
$function$;

-- 12. public.auto_start_next_hand
CREATE OR REPLACE FUNCTION public.auto_start_next_hand(p_room_id uuid, p_expected_hand_number integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  v_prev_blind_level integer := 1;
  v_next_blind_level integer := 1;
  v_hands_per_level integer := 8;
  v_cur_hands_in_level integer := 0;
  v_next_hands_in_level integer := 1;
  v_next_blind_up_reason text := null;
  v_next_previous_blind_level integer := null;
  v_next_blind_up_hand integer := null;
  v_next_is_final_turbo boolean := false;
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
      and p.is_bot = false
      and p.user_id is not null
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.has_left = false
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
  v_prev_blind_level := greatest(1, least(8, coalesce(v_room.blind_level, 1)));
  v_next_is_final_turbo := coalesce(v_room.is_final_turbo, false) or (v_survivor_count = 2);
  v_hands_per_level := case when v_next_is_final_turbo then 5 else 8 end;
  v_cur_hands_in_level := greatest(0, coalesce(v_room.hands_in_blind_level, 0));

  v_next_previous_blind_level := v_room.previous_blind_level;
  v_next_blind_up_hand := v_room.blind_up_hand_number;

  if v_cur_hands_in_level >= v_hands_per_level then
    v_next_blind_level := least(8, v_prev_blind_level + 1);
    v_next_hands_in_level := 1;
    if v_next_blind_level > v_prev_blind_level then
      v_next_blind_up_reason := 'hands';
      v_next_previous_blind_level := v_prev_blind_level;
      v_next_blind_up_hand := v_next_hand_number;
    else
      v_next_blind_up_reason := null;
    end if;
  else
    v_next_blind_level := v_prev_blind_level;
    v_next_hands_in_level := v_cur_hands_in_level + 1;
    if v_cur_hands_in_level = 0 then
      v_next_blind_up_reason := v_room.blind_up_reason;
    else
      v_next_blind_up_reason := null;
    end if;
  end if;

  v_sb := private.get_blind_sb(v_next_blind_level);
  v_bb := private.get_blind_bb(v_next_blind_level);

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
    blind_level = v_next_blind_level,
    hands_in_blind_level = v_next_hands_in_level,
    blind_up_reason = v_next_blind_up_reason,
    previous_blind_level = v_next_previous_blind_level,
    blind_up_hand_number = v_next_blind_up_hand,
    is_final_turbo = v_next_is_final_turbo,
    street = v_next_street,
    pot = v_pot,
    current_bet = v_current_bet,
    min_raise = v_bb,
    dealer_seat = v_next_dealer_seat,
    current_turn_seat = v_first_turn_seat,
    last_aggressor_seat = v_bb_seat,
    street_raise_count = 0,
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
$function$;


-- Preserve exact Zero-Trust execute privileges across all updated functions
revoke all on function private.track_ranked_player_action() from public, anon, authenticated;

revoke all on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb) to service_role;

revoke all on function public.try_match_ranked_queue() from public, anon, authenticated;
grant execute on function public.try_match_ranked_queue() to service_role;

revoke all on function public.auto_start_next_hand(uuid, integer) from public, anon;
grant execute on function public.auto_start_next_hand(uuid, integer) to authenticated, service_role;

revoke all on function public.execute_bot_turn(uuid, uuid, integer, text, integer) from public, anon;
grant execute on function public.execute_bot_turn(uuid, uuid, integer, text, integer) to authenticated, service_role;

revoke all on function public.handle_turn_timeout(uuid) from public, anon;
grant execute on function public.handle_turn_timeout(uuid) to authenticated, service_role;

revoke all on function public.leave_online_room(uuid) from public, anon;
grant execute on function public.leave_online_room(uuid) to authenticated, service_role;

revoke all on function public.forfeit_ranked_match(uuid) from public, anon;
grant execute on function public.forfeit_ranked_match(uuid) to authenticated, service_role;

revoke all on function public.return_friendly_room_to_waiting(uuid) from public, anon;
grant execute on function public.return_friendly_room_to_waiting(uuid) to authenticated, service_role;

grant execute on function public.commit_game_state(uuid, integer, jsonb, jsonb) to authenticated;
