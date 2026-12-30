-- ============================================================================
-- Step 3-10: Pre-Phase-4 Final Stability, Fairness & Anti-Abuse Hardening
--
-- Scope & Isolation:
--   - Preserves ALL existing features:
--     * Phase 1 Offline Chip Board (`game_mode = 'offline'`)
--     * Friendly Online Rooms (`is_ranked = false`) + AI Practice Bots + Awards
--     * Step 3-0 Zero-Trust `settle-hand` Edge Function (NO Edge Function edits!)
--     * Step 3-1 Consecutive 2-Timeout Sit-Out (`handle_turn_timeout`)
--     * Step 3-5 Weekly Top 100 `pg_cron` job (`pocket_arena_weekly_top_100`)
--     * Step 3-6.1 15~23s Matchmaking Jitter & Random Seat Shuffle
--     * Step 3-7.1 `ice_heart` Sniper Rework + Step 3-7.2 Personal HUD RPC
--     * Step 3-8 Disconnect Grace, Explicit Forfeit & Zero-Human Instant End
--     * Step 3-9 Elo-Bomb 4-Layer Defense (Median, ±250 Clamp, Caps, 800 LP Floor)
--       & Escalating 1h Early-Forfeit Cooldown
--
-- What This Migration Adds / Hardens:
--   1. Zombie Ranked Room Server Auto-Cleanup (`public.cleanup_stale_ranked_matches`)
--      + idempotent `pg_cron` job (`pocket_arena_cleanup_stale_ranked_matches`,
--      every 3 minutes `*/3 * * * *`) cleaning official ranked `playing` rooms
--      stale for >= 10 minutes with unified Elo-defended forfeit LP + bot ranking.
--   2. Simultaneous All-In Elimination (Double Bust) Strict Deterministic Rank:
--      Larger `hand_start_chips` always receives higher rank; exact ties break
--      deterministically by `seat_index ASC` so `players.finish_rank` matches
--      LP `resolved_rank` 1:1 with zero duplicate-rank mismatch.
--   3. Multi-Human AI Turn Version Lock (`public.execute_bot_turn`):
--      Adds optional `p_expected_version integer default null` guard under
--      `rooms FOR UPDATE` so concurrent client calls execute strictly once.
--   4. Ranked Anti-Abuse 3 Protections:
--      [A] 10-Minute Same-Human Rematch Avoidance in `try_match_ranked_queue()`
--          (pairwise check against recent ranked rooms; never stalls infinitely
--           because anchor still launches cleanly via 15~23s AI backfill).
--      [B] Minimum 3 Valid Hands (`rooms.valid_hand_count`, excluding BB Walks)
--          required to award Daily 1st-Place AI God-Eye Ticket & Top-Half Skill
--          Badges (normal Elo-defended LP & match count still settle normally).
--      [C] AI Counter to Repeated Preflop All-In Shove Farming:
--          Tracks voluntary preflop jams in sealed `room_match_stats` and widens
--          AI preflop call ranges (`66+`, `A8+`, `A5s+`, `KT+`, `K9s+`, `QJ`,
--          `QTs`, `JTs`) ONLY against aggressors with >= 2 consecutive preflop
--          shoves or >= 45% shove frequency over 4+ hands.
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 참고: `settle-hand` Edge Function은 변경 없음 (재배포 불필요)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extension & Performance Indexes
-- ----------------------------------------------------------------------------

alter table public.rooms
  add column if not exists valid_hand_count integer not null default 0;

-- Fast partial index for 3-minute zombie ranked match cleanup scan
create index if not exists idx_rooms_ranked_playing_updated_at
  on public.rooms (updated_at asc)
  where game_mode = 'online' and is_ranked = true and status = 'playing';

-- Fast partial index for 10-minute same-human rematch avoidance lookup
create index if not exists idx_players_human_user_room
  on public.players (user_id, room_id)
  where is_bot = false and user_id is not null;

-- ----------------------------------------------------------------------------
-- 2. Zombie Ranked Match Server Auto-Cleanup (`cleanup_stale_ranked_matches`)
--    + Idempotent `pg_cron` Registration (`*/3 * * * *`)
--    - Strictly leaves `pocket_arena_weekly_top_100` untouched!
--    - Targets ONLY official ranked matches (`is_ranked = true`, `game_mode = 'online'`,
--      `status = 'playing'`) with `updated_at <= now() - interval '10 minutes'`.
--    - Auto-forfeits surviving humans using the EXACT unified Step 3-9 Elo-bomb
--      defended formula (`private.settle_forfeited_ranked_player_lp`, 800 LP floor),
--      ranks remaining AI bots `1..K` by `chips DESC, seat_index ASC`, marks room
--      `finished` (`finish_reason = 'forfeit_afk'`), and settles room LP cleanly.
-- ----------------------------------------------------------------------------

create or replace function public.cleanup_stale_ranked_matches()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_candidate record;
  v_room public.rooms%rowtype;
  v_alive_count integer;
  v_forfeit_rank integer;
  v_human record;
  v_end_res jsonb;
  v_cleaned_rooms integer := 0;
  v_forfeited_humans integer := 0;
  v_room_ids uuid[] := '{}'::uuid[];
begin
  for v_candidate in
    select r.id
    from public.rooms r
    where r.game_mode = 'online'
      and r.is_ranked = true
      and r.status = 'playing'
      and r.updated_at <= now() - interval '10 minutes'
    order by r.updated_at asc
    limit 50
  loop
    begin
      -- Lock room row non-blockingly; skip if an active request currently holds it
      select * into v_room
      from public.rooms
      where id = v_candidate.id
      for update skip locked;

      if not found then
        continue;
      end if;

      -- Re-verify staleness after acquiring row lock
      if v_room.game_mode <> 'online'
        or v_room.is_ranked <> true
        or v_room.status <> 'playing'
        or v_room.updated_at > now() - interval '10 minutes' then
        continue;
      end if;

      -- Count all currently surviving seats (humans + AI bots)
      select count(*)
      into v_alive_count
      from public.players p
      where p.room_id = v_room.id
        and p.is_eliminated = false
        and p.is_forfeited = false
        and p.finish_rank is null
        and (p.chips > 0 or p.total_hand_bet > 0 or p.is_all_in = true);

      -- Auto-forfeit all surviving humans deterministically (shortest stack receives worst rank)
      for v_human in
        select p.id
        from public.players p
        where p.room_id = v_room.id
          and p.is_bot = false
          and p.user_id is not null
          and p.is_eliminated = false
          and p.is_forfeited = false
          and p.finish_rank is null
          and (p.chips > 0 or p.total_hand_bet > 0 or p.is_all_in = true)
        order by (p.chips + p.total_hand_bet) asc, p.seat_index desc
      loop
        v_forfeit_rank := greatest(1, v_alive_count);
        perform private.settle_forfeited_ranked_player_lp(v_room.id, v_human.id, v_forfeit_rank);
        v_alive_count := greatest(1, v_alive_count - 1);
        v_forfeited_humans := v_forfeited_humans + 1;
      end loop;

      -- Zero surviving humans remain: rank remaining AI bots 1..K by chips DESC, seat_index ASC,
      -- mark room `finished` (`forfeit_afk`), and run `settle_ranked_room_lp`!
      v_end_res := public.check_and_finalize_ranked_zero_human_end(v_room.id, 'forfeit_afk');

      if coalesce((v_end_res->>'finished')::boolean, false) then
        update public.rooms
        set last_action_text = '장시간 미응답으로 공식 랭크전이 자동 마감되었습니다.'
        where id = v_room.id;

        v_cleaned_rooms := v_cleaned_rooms + 1;
        v_room_ids := array_append(v_room_ids, v_room.id);
      end if;
    exception
      when others then
        raise warning '[cleanup_stale_ranked_matches] failed for room %: %', v_candidate.id, sqlerrm;
    end;
  end loop;

  return jsonb_build_object(
    'cleaned_rooms', v_cleaned_rooms,
    'forfeited_humans', v_forfeited_humans,
    'room_ids', v_room_ids,
    'ran_at', now()
  );
end;
$$;

revoke all on function public.cleanup_stale_ranked_matches() from public, anon, authenticated;
grant execute on function public.cleanup_stale_ranked_matches() to service_role;

-- Idempotent pg_cron registration (ONLY unschedules this specific job name;
-- NEVER touches `pocket_arena_weekly_top_100`!)
do $$
declare
  v_job record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for v_job in
      select jobid
      from cron.job
      where jobname = 'pocket_arena_cleanup_stale_ranked_matches'
    loop
      perform cron.unschedule(v_job.jobid);
    end loop;

    perform cron.schedule(
      'pocket_arena_cleanup_stale_ranked_matches',
      '*/3 * * * *',
      'select public.cleanup_stale_ranked_matches();'
    );
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Update Action Trigger (`private.track_ranked_player_action`)
--    - Preserves Step 3-7.1 `last_preflop_vpip_hand` / `last_preflop_fold_hand`
--      and Turn/River `hand_action_events` logging identically.
--    - Adds `last_preflop_shove_hand` into sealed `room_match_stats` whenever a
--      player makes a voluntary preflop all-in / jam raise (>= 75% start stack
--      or >= 15 BB raise, or true all-in raise) so AI bots can detect repeated
--      preflop shove farming in real time.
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
  --       (+ `last_preflop_shove_hand` if voluntary preflop all-in / overbet jam)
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
            or new.total_hand_bet >= greatest(v_bb * 15, floor(greatest(old.hand_start_chips, 1) * 0.75)::integer)
          )
        );

        v_patch := jsonb_build_object('last_preflop_vpip_hand', v_room.hand_number)
          || case
            when v_is_preflop_jam then jsonb_build_object('last_preflop_shove_hand', v_room.hand_number)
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
-- 4. Update `public.settle_online_hand`:
--    - Increments `rooms.valid_hand_count` on every non-BB-Walk hand.
--    - Updates `consecutive_preflop_shoves` & `total_preflop_shoves` in sealed
--      `room_match_stats` for AI anti-shove detection.
--    - Double Bust (Simultaneous Elimination): strictly ranks higher
--      `hand_start_chips` first, breaking exact ties deterministically by
--      `seat_index ASC` (zero duplicate `finish_rank` vs LP mismatch!).
--    - Preserves Step 3-7.1 `ice_heart` sniper state machine & Step 3-8
--      zero-human instant end check identically.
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
  -- (everyone folded preflop to BB who never voluntarily acted)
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

  -- Record hands_played, dipped_below_5bb, Ice Heart sniper state, and preflop shove counters
  -- into SEALED room_match_stats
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

    select stats into v_cur_stats
    from public.room_match_stats
    where room_id = p_room_id
      and player_id = v_p.player_id
    for update;

    v_cur_stats := coalesce(v_cur_stats, '{}'::jsonb);

    v_prev_consec := coalesce((v_cur_stats->>'consecutive_preflop_folds')::integer, 0);
    v_prev_snipe := coalesce((v_cur_stats->>'ice_heart_snipe_count')::integer, 0);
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
    v_won_pot := (
      coalesce((p_result_json->'payouts'->>(v_p.player_id::text))::integer, 0) > 0
      or (p_settlement_type = 'fold_win' and v_p.is_folded = false and not v_is_bb_walk)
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
      stats = v_next_stats,
      updated_at = now()
    where room_id = p_room_id
      and player_id = v_p.player_id;
  end loop;

  if p_result_json ? '_handBadgeEvents' then
    perform public.record_ranked_hand_stats(p_room_id, p_result_json->'_handBadgeEvents');
  end if;

  -- Clean up temporary Turn/River action log for this settled hand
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

  -- Simultaneous Double Bust Elimination Ranking (International Tournament Standard):
  --   1. Larger `hand_start_chips` receives strictly higher rank
  --   2. Exact `hand_start_chips` tie breaks deterministically by `seat_index ASC`
  --      so `players.finish_rank` ALWAYS matches 6-Max LP `resolved_rank` 1:1!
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
      -- Immediate zero-human end check after natural bust -> preserves human rank, LP & badges!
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
-- 5. Update `public.settle_ranked_room_lp`:
--    - Minimum 3 Valid Hands Gate (`rooms.valid_hand_count >= 3`, excl. BB Walks):
--      * When `valid_hand_count < 3` (ultra-short mass-forfeit match):
--        - Normal Elo-defended LP (Step 3-9 median, ±250 clamp, 800 LP floor)
--          and `games_played` / `first_place_count` / `top3_count` STILL settle!
--        - Daily 1st-Place AI God-Eye Ticket is NOT awarded (and does NOT
--          consume today's daily quota!).
--        - All 8 Top-Half Skill Badges (+ `phoenix`) are NOT awarded.
--    - Preserves Step 3-9 unified calculator, per-player `lp_settled` idempotency,
--      Step 3-7.1 `ice_heart` sniper rule, and all 18 badges identically!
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

  -- Top-Half Cut: ceil(totalPlayers / 2) -> 6p: <=3
  v_top_half_cutoff := ceil(greatest(v_total_players, 1)::numeric / 2.0)::integer;

  -- Minimum 3 valid hands (excluding pure preflop BB Walks) for daily ticket & Top-Half skill badges
  v_valid_hand_count := coalesce(v_room.valid_hand_count, 0);
  v_meets_min_valid_hands := (v_valid_hand_count >= 3);

  -- Ensure every human participant has a player_profiles row (bots NEVER touch player_profiles!)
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

  -- Lock all unsettled human participant profiles in deterministic order (prevents deadlocks)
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

  -- Snapshot pre-settlement LP of ALL seated participants BEFORE updating any profile,
  -- and compute the exact room median LP (`percentile_cont(0.5)`) across all 6 seats!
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
    -- CRITICAL IDEMPOTENCY GUARD: skip humans already settled via `forfeit_ranked_match`!
    if v_player.lp_settled = true then
      continue;
    end if;

    v_lp_before := greatest(800, coalesce((v_pre_lps->>(v_player.id::text))::integer, 1000));

    -- AI bots: NEVER touch player_profiles, user_badges, user_badge_progress, or tickets!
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

    select coalesce(rms.stats, '{}'::jsonb)
    into v_stats
    from public.room_match_stats rms
    where rms.room_id = p_room_id
      and rms.player_id = v_player.id;

    v_stats := coalesce(v_stats, '{}'::jsonb);
    -- Top-Half skill badges require BOTH Top-Half finish AND >= 3 valid hands (excl. BB Walks)
    v_is_top_half := v_meets_min_valid_hands
      and (not coalesce(v_player.is_forfeited, false))
      and (v_player.resolved_rank <= v_top_half_cutoff);
    v_pre_games := coalesce(v_profile.games_played, 0);

    -- Unified Defended LP Calculation (Median + ±250 Clamp + 1st>=+15/2nd>=+2/Loss>=-35 + 800 Floor)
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

    -- Daily 1st-Place AI God-Eye Ticket requires >= 3 valid hands (excl. BB Walks)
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

    -- ========================================================================
    -- Match-End Batch Flush of ALL 17 Gameplay Badges
    -- (Top-Half skill badges gated on `v_is_top_half` which requires >= 3 valid hands)
    -- ========================================================================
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

    -- [Top-Half Skill 2/8] ice_heart (Sniper-style: >= 3 consecutive preflop folds -> win next played hand)
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'ice_heart_snipe_count')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'ice_heart', v_cnt, 1, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'ice_heart'); end if;
      end if;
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

-- ----------------------------------------------------------------------------
-- 6. Ranked Matchmaking: 10-Minute Same-Human Rematch Avoidance
--    - Helper `private.had_recent_ranked_match_together(uuid, uuid)`
--    - Preserves Step 3-6.1 15~23s jitter, expanding LP windows, 1,420 LP bot
--      cap, and explicit random seat shuffle (`ORDER BY random()`).
--    - Never stalls infinitely: if the only other waiting humans are recent
--      rematch opponents, anchor still launches cleanly via the 15~23s AI
--      hybrid backfill timer into separate rooms!
-- ----------------------------------------------------------------------------

create or replace function private.had_recent_ranked_match_together(
  p_uid_a uuid,
  p_uid_b uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.players p1
    join public.players p2
      on p2.room_id = p1.room_id
    join public.rooms r
      on r.id = p1.room_id
    where p1.user_id = p_uid_a
      and p2.user_id = p_uid_b
      and p1.is_bot = false
      and p2.is_bot = false
      and r.game_mode = 'online'
      and r.is_ranked = true
      and greatest(r.created_at, r.updated_at) >= now() - interval '10 minutes'
  );
$$;

revoke all on function private.had_recent_ranked_match_together(uuid, uuid)
  from public, anon, authenticated;

create or replace function public.try_match_ranked_queue()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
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

  v_anchor record;
  v_anchor_wait_sec integer;
  v_anchor_is_novice boolean;
  v_backfill_sec integer;
  v_lp_window integer;

  v_cand record;
  v_alt record;
  v_alt_window integer;
  v_has_recent_rematch boolean;

  v_human_uids uuid[];
  v_human_nicks text[];
  v_human_lps integer[];
  v_human_games integer[];
  v_human_count integer;
  v_alt_uids uuid[];
  v_alt_nicks text[];
  v_alt_lps integer[];
  v_alt_games integer[];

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

  -- 1. Evict stale ghost entries (> 20s without heartbeat; active clients ping every 2s)
  delete from public.ranked_queue
  where status = 'waiting'
    and last_seen_at < now() - interval '20 seconds';

  -- 2. Defense-in-depth: remove waiting entries already bound to an active ranked room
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

  -- 3. Iteratively launch eligible 6-Max rooms (bounded to 10 rooms per call)
  while v_loop_guard < 10 loop
    v_loop_guard := v_loop_guard + 1;

    -- Pick the oldest waiting anchor player
    select
      q.user_id,
      q.nickname,
      q.lp,
      q.joined_at,
      coalesce(pp.games_played, 0) as games_played
    into v_anchor
    from public.ranked_queue q
    left join public.player_profiles pp on pp.user_id = q.user_id
    where q.status = 'waiting'
    order by q.joined_at asc, q.user_id asc
    limit 1;

    exit when not found;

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

    -- Build pairwise non-rematch compatible human pod around `v_anchor` (up to 6 humans).
    -- Anti-collusion: excludes pairing two humans who played together in an official ranked
    -- room within the last 10 minutes. Anchor ALWAYS remains eligible so it can still launch
    -- cleanly with AI backfill once `v_backfill_sec` (15~23s) elapses (zero infinite wait!).
    v_human_uids := array[v_anchor.user_id];
    v_human_nicks := array[v_anchor.nickname];
    v_human_lps := array[v_anchor.lp];
    v_human_games := array[v_anchor.games_played];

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
      exit when array_length(v_human_uids, 1) >= 6;

      select exists (
        select 1
        from unnest(v_human_uids) as existing_uid
        where private.had_recent_ranked_match_together(existing_uid, v_cand.user_id)
      ) into v_has_recent_rematch;

      if not v_has_recent_rematch then
        v_human_uids := array_append(v_human_uids, v_cand.user_id);
        v_human_nicks := array_append(v_human_nicks, v_cand.nickname);
        v_human_lps := array_append(v_human_lps, v_cand.lp);
        v_human_games := array_append(v_human_games, v_cand.games_played);
      end if;
    end loop;

    v_human_count := coalesce(array_length(v_human_uids, 1), 0);

    -- Check launch condition:
    --   A. Early launch: 6 pairwise-clean compatible real humans -> launch immediately (0 AI)
    --   B. Jittered backfill launch: anchor reached v_backfill_sec (15~23s) -> backfill to 6-Max
    if v_human_count < 6 then
      if v_anchor_wait_sec < v_backfill_sec then
        -- Check if ANY other waiting anchor can form a 6-human non-rematch pod right now
        v_human_count := 0;
        for v_alt in
          select
            a.user_id,
            a.nickname,
            a.lp,
            coalesce(app.games_played, 0) as games_played,
            greatest(0, floor(extract(epoch from (now() - a.joined_at)))::integer) as wait_sec
          from public.ranked_queue a
          left join public.player_profiles app on app.user_id = a.user_id
          where a.status = 'waiting'
            and a.user_id <> v_anchor.user_id
          order by a.joined_at asc, a.user_id asc
        loop
          if v_alt.wait_sec < 8 then
            v_alt_window := 100;
          elsif v_alt.wait_sec < 14 then
            v_alt_window := 250;
          else
            v_alt_window := null;
          end if;

          v_alt_uids := array[v_alt.user_id];
          v_alt_nicks := array[v_alt.nickname];
          v_alt_lps := array[v_alt.lp];
          v_alt_games := array[v_alt.games_played];

          for v_cand in
            select
              q2.user_id,
              q2.nickname,
              q2.lp,
              coalesce(pp2.games_played, 0) as games_played
            from public.ranked_queue q2
            left join public.player_profiles pp2 on pp2.user_id = q2.user_id
            where q2.status = 'waiting'
              and q2.user_id <> v_alt.user_id
              and (
                v_alt_window is null
                or abs(q2.lp - v_alt.lp) <= v_alt_window
                or (v_alt.games_played < 3 and v_alt.wait_sec < 8 and q2.lp between 950 and 1050)
              )
            order by abs(q2.lp - v_alt.lp) asc, q2.joined_at asc, q2.user_id asc
          loop
            exit when array_length(v_alt_uids, 1) >= 6;

            select exists (
              select 1
              from unnest(v_alt_uids) as existing_uid
              where private.had_recent_ranked_match_together(existing_uid, v_cand.user_id)
            ) into v_has_recent_rematch;

            if not v_has_recent_rematch then
              v_alt_uids := array_append(v_alt_uids, v_cand.user_id);
              v_alt_nicks := array_append(v_alt_nicks, v_cand.nickname);
              v_alt_lps := array_append(v_alt_lps, v_cand.lp);
              v_alt_games := array_append(v_alt_games, v_cand.games_played);
            end if;
          end loop;

          if coalesce(array_length(v_alt_uids, 1), 0) = 6 then
            v_human_uids := v_alt_uids;
            v_human_nicks := v_alt_nicks;
            v_human_lps := v_alt_lps;
            v_human_games := v_alt_games;
            v_human_count := 6;
            exit;
          end if;
        end loop;

        exit when v_human_count < 6;
      end if;
    end if;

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
$$;

revoke all on function public.try_match_ranked_queue() from public, anon, authenticated;
grant execute on function public.try_match_ranked_queue() to service_role;

-- ----------------------------------------------------------------------------
-- 7. Upgrade `private.evaluate_bot_context` & `public.execute_bot_turn`:
--    - Adds `low_rank` & `is_pair` to `private.evaluate_bot_context`
--    - Adds strict `p_expected_version integer default null` version lock
--      inside `rooms FOR UPDATE` (drops old 4-arg overload cleanly first)
--    - Adds conditional AI Counter to Repeated Preflop All-In Shove Farming:
--      * Triggers ONLY when facing a preflop all-in/jam from an aggressor with
--        >= 2 consecutive preflop shoves OR (>= 4 hands AND >= 45% shove rate)
--      * Widens preflop call range (`66+`, `A8o+`, `A5s+`, `KTo+`, `K9s+`,
--        `QJo`, `QTs`, `JTs`; and `44+` / `A4+` / `K9o+` / `QTo+` on 3+ streak)
--      * Normal non-shove-spammer play across all 4 personas is 100% unchanged!
-- ----------------------------------------------------------------------------

create or replace function private.evaluate_bot_context(
  p_hole text[],
  p_board text[]
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_strength numeric;
  v_board_len integer := coalesce(cardinality(p_board), 0);
  v_r1 integer := 0;
  v_r2 integer := 0;
  v_s1 text := '';
  v_s2 text := '';
  v_all text[];
  v_has_flush_draw boolean := false;
  v_has_straight_draw boolean := false;
  v_is_flush_board boolean := false;
  v_is_connected_board boolean := false;
  v_is_paired_board boolean := false;
  v_distinct_board integer[];
  v_distinct_all integer[];
  v_run integer := 1;
  v_max_run integer := 1;
  v_i integer;
  v_wetness integer := 0;
  v_board_max integer := 0;
  v_is_weak_pair boolean := false;
  v_is_monster boolean := false;
begin
  v_strength := private.evaluate_bot_hand_strength(p_hole, p_board);

  if coalesce(cardinality(p_hole), 0) = 2 then
    v_r1 := private.card_rank_value(p_hole[1]);
    v_r2 := private.card_rank_value(p_hole[2]);
    v_s1 := right(p_hole[1], 1);
    v_s2 := right(p_hole[2], 1);
  end if;

  if v_board_len >= 3 then
    v_all := p_hole || p_board;

    select exists (
      select 1
      from unnest(p_board) as c
      group by right(c, 1)
      having count(*) >= 3
    ) into v_is_flush_board;

    select exists (
      select 1
      from unnest(p_board) as c
      group by private.card_rank_value(c)
      having count(*) >= 2
    ) into v_is_paired_board;

    select coalesce(max(private.card_rank_value(c)), 0)
    into v_board_max
    from unnest(p_board) as c;

    select array_agg(rk order by rk asc)
    into v_distinct_board
    from (select distinct private.card_rank_value(c) as rk from unnest(p_board) as c) t;

    if coalesce(array_length(v_distinct_board, 1), 0) >= 3 then
      for v_i in 1..(array_length(v_distinct_board, 1) - 2) loop
        if (v_distinct_board[v_i + 2] - v_distinct_board[v_i]) <= 4 then
          v_is_connected_board := true;
          exit;
        end if;
      end loop;
    end if;

    if v_board_len < 5 then
      select exists (
        select 1
        from unnest(v_all) as c
        group by right(c, 1)
        having count(*) = 4 and right(c, 1) in (v_s1, v_s2)
      ) into v_has_flush_draw;

      select array_agg(rk order by rk asc)
      into v_distinct_all
      from (
        select distinct private.card_rank_value(c) as rk from unnest(v_all) as c
        union
        select 1 where exists (
          select 1 from unnest(v_all) as c where private.card_rank_value(c) = 14
        )
      ) t;

      if coalesce(array_length(v_distinct_all, 1), 0) >= 4 then
        for v_i in 2..array_length(v_distinct_all, 1) loop
          if v_distinct_all[v_i] = v_distinct_all[v_i - 1] + 1 then
            v_run := v_run + 1;
            if v_run > v_max_run then v_max_run := v_run; end if;
          else
            v_run := 1;
          end if;
        end loop;
        v_has_straight_draw := (v_max_run = 4);
      end if;
    end if;

    if v_is_flush_board then v_wetness := v_wetness + 1; end if;
    if v_is_connected_board then v_wetness := v_wetness + 1; end if;
    if v_is_paired_board then v_wetness := v_wetness + 1; end if;

    v_is_weak_pair := (v_strength >= 0.45 and v_strength < 0.63);
    v_is_monster := (v_strength >= 0.78);
  end if;

  return jsonb_build_object(
    'strength', v_strength,
    'has_flush_draw', v_has_flush_draw,
    'has_straight_draw', v_has_straight_draw,
    'is_strong_draw', (v_has_flush_draw or v_has_straight_draw),
    'is_flush_board', v_is_flush_board,
    'is_connected_board', v_is_connected_board,
    'is_paired_board', v_is_paired_board,
    'wetness', v_wetness,
    'is_weak_pair', v_is_weak_pair,
    'is_monster', v_is_monster,
    'is_suited', (v_s1 <> '' and v_s1 = v_s2),
    'is_pair', (v_r1 > 0 and v_r1 = v_r2),
    'high_rank', greatest(v_r1, v_r2),
    'low_rank', least(v_r1, v_r2)
  );
end;
$$;

revoke all on function private.evaluate_bot_context(text[], text[]) from public, anon, authenticated;

-- Drop old 4-arg overload cleanly before defining 5-arg version with default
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
  v_hole_cards text[];
  v_ctx jsonb;
  v_strength numeric;
  v_is_strong_draw boolean;
  v_is_flush_board boolean;
  v_is_connected_board boolean;
  v_wetness integer;
  v_is_weak_pair boolean;
  v_is_monster boolean;
  v_is_suited boolean;
  v_is_pair boolean;
  v_high_rank integer;
  v_low_rank integer;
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
  v_facing_preflop_jam boolean := false;
  v_agg_player_id uuid := null;
  v_agg_stats jsonb := null;
  v_agg_hands integer := 0;
  v_agg_prev_consec_shoves integer := 0;
  v_agg_prev_total_shoves integer := 0;
  v_agg_shoved_this_hand boolean := false;
  v_agg_eff_consec_shoves integer := 0;
  v_agg_eff_total_shoves integer := 0;
  v_agg_eff_hands integer := 0;
  v_is_shove_spammer boolean := false;
  v_should_punish_shove boolean := false;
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

  -- Strictly online rooms ONLY (offline chip board completely excluded)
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

  -- Ensure deck/hole cards exist on Hand #1 if first actor is a bot
  if not exists (
    select 1
    from public.hand_decks
    where room_id = p_room_id
      and hand_number = v_room.hand_number
  ) then
    perform public.deal_online_hand(p_room_id);
    select * into v_room from public.rooms where id = p_room_id;
  end if;

  -- Zero-Trust: read bot's private hole cards strictly inside SECURITY DEFINER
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
  v_is_suited := coalesce((v_ctx->>'is_suited')::boolean, false);
  v_is_pair := coalesce((v_ctx->>'is_pair')::boolean, false);
  v_high_rank := coalesce((v_ctx->>'high_rank')::integer, 0);
  v_low_rank := coalesce((v_ctx->>'low_rank')::integer, 0);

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
  -- Conditional Anti-Preflop-Shove-Farming Detector
  --   Activates ONLY when facing a preflop all-in/jam from an aggressor who has:
  --     - >= 2 consecutive preflop shoves (including this hand), OR
  --     - >= 4 hands played with >= 45% preflop shove frequency
  --   Never alters AI behavior against normal single shoves or regular play!
  -- ==========================================================================
  if v_room.street = 'preflop'
    and v_to_call > 0
    and v_room.last_aggressor_seat is not null
    and v_room.last_aggressor_seat <> v_actor.seat_index then
    select p.id
    into v_agg_player_id
    from public.players p
    where p.room_id = p_room_id
      and p.seat_index = v_room.last_aggressor_seat
      and p.is_eliminated = false
      and p.is_folded = false
      and (
        p.is_all_in = true
        or p.total_hand_bet >= greatest(v_bb * 15, floor(greatest(p.hand_start_chips, 1) * 0.75)::integer)
        or v_call_amt >= greatest(v_bb * 12, floor(greatest(v_actor.chips, 1) * 0.50)::integer)
      )
    limit 1;

    if v_agg_player_id is not null then
      v_facing_preflop_jam := true;

      select rms.stats
      into v_agg_stats
      from public.room_match_stats rms
      where rms.room_id = p_room_id
        and rms.player_id = v_agg_player_id;

      if v_agg_stats is not null then
        v_agg_hands := coalesce((v_agg_stats->>'hands_played')::integer, 0);
        v_agg_prev_consec_shoves := coalesce((v_agg_stats->>'consecutive_preflop_shoves')::integer, 0);
        v_agg_prev_total_shoves := coalesce((v_agg_stats->>'total_preflop_shoves')::integer, 0);
        v_agg_shoved_this_hand := (
          coalesce((v_agg_stats->>'last_preflop_shove_hand')::integer, -1) = v_room.hand_number
        );

        v_agg_eff_consec_shoves := case
          when v_agg_shoved_this_hand then v_agg_prev_consec_shoves + 1
          else v_agg_prev_consec_shoves
        end;
        v_agg_eff_total_shoves := case
          when v_agg_shoved_this_hand then v_agg_prev_total_shoves + 1
          else v_agg_prev_total_shoves
        end;
        v_agg_eff_hands := v_agg_hands + 1;

        v_is_shove_spammer := (
          v_agg_eff_consec_shoves >= 2
          or (
            v_agg_eff_hands >= 4
            and v_agg_eff_total_shoves >= 2
            and (v_agg_eff_total_shoves::numeric / v_agg_eff_hands::numeric) >= 0.45
          )
        );
      end if;
    end if;
  end if;

  if v_facing_preflop_jam and v_is_shove_spammer then
    -- Base punish range (~18% per seat -> ~63% table snap-call punish rate across 5 AI):
    --   66+, A8o+, A5s+, KTo+, K9s+, QJo, QTs, JTs
    -- Escalated punish range on 3+ consecutive shoves (~25% per seat):
    --   44+, A4o+, A2s+, K9o+, QTo+
    v_should_punish_shove := (
      (v_is_pair and v_high_rank >= 6)
      or (v_high_rank = 14 and (v_low_rank >= 8 or (v_is_suited and v_low_rank >= 5)))
      or (v_high_rank = 13 and (v_low_rank >= 10 or (v_is_suited and v_low_rank >= 9)))
      or (v_high_rank = 12 and (v_low_rank >= 11 or (v_is_suited and v_low_rank >= 10)))
      or (v_high_rank = 11 and v_low_rank = 10 and v_is_suited)
      or (
        v_agg_eff_consec_shoves >= 3
        and (
          (v_is_pair and v_high_rank >= 4)
          or (v_high_rank = 14 and (v_low_rank >= 4 or v_is_suited))
          or (v_high_rank = 13 and v_low_rank >= 9)
          or (v_high_rank = 12 and v_low_rank >= 10)
        )
      )
    );
  end if;

  -- ==========================================================================
  -- 4-Persona Decision Engine: rookie / regular / tag / shark
  -- (With conditional anti-shove-spammer punish override ONLY when triggered!)
  -- ==========================================================================
  if v_should_punish_shove then
    if v_can_raise and v_eff >= 0.74 then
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
