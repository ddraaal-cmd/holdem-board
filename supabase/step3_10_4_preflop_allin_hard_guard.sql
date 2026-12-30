-- ============================================================================
-- Step 3-10.4: Preflop All-In Hard Early-Exit Guard, Hand 1 / Pot-Committed
--              Safety & `[AI-PreflopAllIn]` 1-Line Verification Log
--
-- Hardening Summary (keeps all Step 3-10.3 ranges 100% intact):
--   1. Priority #1 Hard Guard:
--      - Evaluates Preflop All-In Defense BEFORE `evaluate_bot_context`,
--        random `v_eff` jitter, and ALL 4 persona branches (`rookie`/`regular`/
--        `tag`/`shark`).
--      - Wraps the entire 4-persona decision tree inside
--        `if not v_is_preflop_allin_spot then ... end if;` so a `fold` verdict
--        from the defense line can NEVER be preceded or overwritten by any
--        persona or random roll.
--      - Closes the 15BB~59% non-all-in preflop jam gap on deep stacks
--        (`v_to_call >= v_bb * 15 and v_room.current_bet >= v_bb * 15`) and
--        treats `chips = 0` equivalently to `is_all_in = true`.
--   2. Hand 1 & Pot-Committed Bulletproofing:
--      - Guarantees `v_bb := greatest(10, coalesce(..., 10))` (never 0/NULL).
--      - Guarantees `v_raiser_total_bet` falls back to `v_room.current_bet`
--        and `v_to_call + v_ai_current_bet`, and `v_effective_bb <= 0` falls
--        back to AI stack BB (never misclassified as <= 5BB short stack).
--      - Computes `v_is_pot_committed` strictly with denominator
--        `ai_remaining_chips + ai_current_bet` (`v_ai_current_bet / v_ai_total_stack >= 0.50`),
--        so posting 1BB (10 / 1000 = 1%) on Hand 1 is strictly `false`.
--   3. 1-Line Verification Log (Zero-Trust: NO hole cards exposed to clients):
--      - Emits `[AI-PreflopAllIn] seat=... hand=... effectiveBB=... farmingTriggered=... decision=...`
--        to Postgres logs (`RAISE LOG`) AND returns it in RPC response
--        `preflop_allin_log` for browser console visibility.
--
-- Scope Isolation:
--   - Normal preflop opens (2~4BB) and ALL post-flop (Flop/Turn/River) logic
--     remain 100% unchanged.
--   - `settle-hand` Edge Function contains NO AI logic -> redeployment NOT needed.
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Harden `private.should_call_preflop_allin`:
--    - Prevents `p_effective_bb <= 0` or NULL from ever entering short-stack call
--      branches (defaults safely to 100BB deep-stack defense).
--    - Keeps all Step 3-10.3 ranges 100% identical.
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
  v_eff_bb numeric := 100;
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

  -- Safety fallback: NULL or <= 0 effective BB ALWAYS defaults to deep stack (100BB),
  -- NEVER to short-stack <= 5BB call range!
  v_eff_bb := case
    when p_effective_bb is null or p_effective_bb <= 0 then 100
    else p_effective_bb
  end;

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
    if v_eff_bb > 15 then
      return v_is_qq_plus_ak; -- Deep / Middle multiway: strictly QQ+, AK
    else
      return v_is_tt_plus_aq; -- Short multiway: strictly TT+, AQ+
    end if;
  end if;

  -- 2) Heads-Up vs Verified Shove-Spammer (`>= 3` 15BB+ shoves in 8 hands OR `>= 2` consecutive 20BB+ shoves)
  --    Applies ONLY on deep/middle stacks (> 15BB); short stacks use standard push/fold below.
  if coalesce(p_is_shove_spammer, false) and v_eff_bb > 15 then
    if p_persona = 'tag' then
      return v_is_jj_plus_ak; -- Tight AI strictly holds JJ+, AK
    else
      return v_is_99_plus_ajs_aqo; -- Aggressive/Balanced capped strictly at 99+, AJs+, AQo+
    end if;
  end if;

  -- 3) Standard 3-Tier Effective-BB Preflop All-In Defense Line (All AI Tiers)
  -- [A] Deep Stack (`effective_bb >= 25`):
  if v_eff_bb >= 25 then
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

    -- TT and below, AJo, ATo, KQo, J5o, etc. -> ALWAYS FOLD (0% call)
    return false;
  end if;

  -- [B] Middle Stack (`15 < effective_bb < 25`):
  if v_eff_bb > 15 then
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
  if v_eff_bb > 10 then
    return (v_is_pair and v_hi >= 7)
      or (v_hi = 14 and (v_lo >= 11 or (v_is_suited and v_lo >= 10)))
      or (v_hi = 13 and v_lo = 12 and v_is_suited);
  end if;

  -- [C2] Short Stack (`effective_bb <= 10`): 66+, A9s+, ATo+, KJs+, QJs
  if (v_is_pair and v_hi >= 6)
    or (v_hi = 14 and (v_lo >= 10 or (v_is_suited and v_lo >= 9)))
    or (v_hi = 13 and v_lo >= 11 and v_is_suited)
    or (v_hi = 12 and v_lo >= 11 and v_is_suited) then
    return true;
  end if;

  -- Ultra-short (`<= 5BB`) slight pot-odds relaxation when getting good odds (<= 0.38)
  if v_eff_bb <= 5 and coalesce(p_pot_odds, 0.5) <= 0.38 then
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
-- 2. Upgrade `public.execute_bot_turn`:
--    - Promotes Preflop All-In Defense Line to Priority #1 hard guard BEFORE
--      `evaluate_bot_context`, `v_eff` random jitter, and ALL 4 persona branches.
--    - Adds `[AI-PreflopAllIn] seat=... hand=... effectiveBB=... farmingTriggered=... decision=...`
--      1-line log (Postgres `RAISE LOG` + Zero-Trust RPC field `preflop_allin_log`).
--    - Keeps normal 2~4BB preflop opens & ALL post-flop decisions 100% untouched.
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
  v_strength numeric := 0.35;
  v_is_strong_draw boolean := false;
  v_is_flush_board boolean := false;
  v_is_connected_board boolean := false;
  v_wetness integer := 0;
  v_is_weak_pair boolean := false;
  v_is_monster boolean := false;
  v_persona text;
  v_eff numeric := 0.35;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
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
      v_blind_bbs[least(((greatest(coalesce(v_room.hand_number, 1), 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))],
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
$$;

revoke all on function public.execute_bot_turn(uuid, uuid, integer, text, integer) from public, anon;
grant execute on function public.execute_bot_turn(uuid, uuid, integer, text, integer) to authenticated;
