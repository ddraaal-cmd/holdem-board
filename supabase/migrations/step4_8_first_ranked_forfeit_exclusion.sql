-- ============================================================================
-- Step 4-8: Official Ranked `first_ranked` ('아레나 입문자') Badge Exception
--           for Self-Forfeit / AFK Endings
--
-- Goals:
--   1. `private.settle_forfeited_ranked_player_lp(p_room_id, p_player_id, p_forfeit_rank)`
--      - Stop unlocking `first_ranked` and stop writing its `user_badge_progress`
--        completion count when a human player explicitly forfeits
--        (`forfeit_ranked_match`) or is auto-forfeited for 10-min staleness
--        (`cleanup_stale_ranked_matches`).
--      - Keep `player_profiles.games_played`, `games_20`, LP floor (800),
--        Beginner 3-Game Shield anti-abuse, and escalating early-forfeit
--        cooldowns 100% intact.
--   2. `public.settle_ranked_room_lp(p_room_id)`
--      - Preserve 100% of Step 3-10.1 (`rms.ice_heart_snipe_count` sync,
--        Elo median defense, 800 LP floor, daily 1st-place ticket, all other
--        16 official badges).
--      - Exclude `first_ranked` unlock & `user_badge_progress` completion count
--        ONLY for players who themselves ended via forfeit or AFK
--        (`is_forfeited = true OR is_sitting_out = true OR has_left = true`).
--      - Normal wins, normal eliminations (including 1~2 hand all-in busts),
--        and forfeit wins caused by opponents' AFK/leave continue to unlock
--        `first_ranked` cleanly with NO hand-count restriction.
--   3. Strictly preserve Zero-Trust privileges (`service_role` / `private` only)
--      and leave AI God's Eye, friendly chat, and 25s ranked timer untouched.
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- 1. Update `private.settle_forfeited_ranked_player_lp`:
--    Exclude `first_ranked` unlock & `user_badge_progress` count on self-forfeit / stale AFK
create or replace function private.settle_forfeited_ranked_player_lp(
  p_room_id uuid,
  p_player_id uuid,
  p_forfeit_rank integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.rooms%rowtype;
  v_player public.players%rowtype;
  v_profile public.player_profiles%rowtype;
  v_fallback_nick text;
  v_room_median_lp numeric;
  v_calc jsonb;
  v_lp_before integer;
  v_base_delta integer;
  v_elo_delta integer;
  v_shield_applied boolean;
  v_table_median_int integer;
  v_lp_delta integer;
  v_lp_after integer;
  v_hit_lp_floor boolean;
  v_next_games integer;
  v_match_unlocked text[] := '{}'::text[];
  v_did_unlock boolean;
  v_is_early_forfeit boolean := false;
  v_early_count_1h integer := 0;
  v_cooldown_until timestamptz := null;
  v_cooldown_minutes integer := 0;
  v_early_warning boolean := false;
  v_now timestamptz := now();
begin
  select * into v_room
  from public.rooms
  where id = p_room_id;

  select * into v_player
  from public.players
  where id = p_player_id
    and room_id = p_room_id
  for update;

  if not found or v_player.is_bot or v_player.user_id is null then
    raise exception 'INVALID_FORFEIT_PLAYER';
  end if;

  -- Per-player idempotency: never deduct LP or log cooldown twice
  if v_player.lp_settled = true then
    select pp.ranked_cooldown_until
    into v_cooldown_until
    from public.player_profiles pp
    where pp.user_id = v_player.user_id;

    select count(*)::integer
    into v_early_count_1h
    from public.ranked_forfeit_logs rfl
    where rfl.user_id = v_player.user_id
      and rfl.is_early_forfeit = true
      and rfl.created_at >= v_now - interval '1 hour';

    if v_cooldown_until is not null and v_cooldown_until <= v_now then
      v_cooldown_until := null;
    end if;

    return jsonb_build_object(
      'already_settled', true,
      'final_rank', v_player.finish_rank,
      'lp_before', v_player.lp_before,
      'lp_base_delta', v_player.lp_base_delta,
      'lp_elo_delta', v_player.lp_elo_delta,
      'lp_shield_applied', coalesce(v_player.lp_shield_applied, false),
      'lp_table_avg', v_player.lp_table_avg,
      'lp_delta', v_player.lp_delta,
      'lp_after', v_player.lp_after,
      'applied_lp_delta', v_player.lp_delta,
      'new_lp', v_player.lp_after,
      'hit_lp_floor', (not coalesce(v_player.lp_shield_applied, false)) and coalesce(v_player.lp_after, 1000) <= 800,
      'is_early_forfeit', false,
      'early_forfeit_warning', false,
      'early_forfeit_count_1h', v_early_count_1h,
      'cooldown_until', v_cooldown_until,
      'cooldown_minutes', case
        when v_cooldown_until is not null then greatest(1, ceil(extract(epoch from (v_cooldown_until - v_now)) / 60.0)::integer)
        else 0
      end
    );
  end if;

  -- Ensure profile row exists & lock FOR UPDATE
  select * into v_profile
  from public.player_profiles pp
  where pp.user_id = v_player.user_id
  for update;

  if not found then
    v_fallback_nick := left(btrim(coalesce(nullif(v_player.nickname, ''), 'Player')), 12);
    if char_length(v_fallback_nick) < 2 then
      v_fallback_nick := 'P_' || substr(replace(v_player.user_id::text, '-', ''), 1, 8);
    end if;

    begin
      insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
      values (v_player.user_id, v_fallback_nick, 1000, null)
      on conflict (user_id) do nothing;
    exception
      when unique_violation then
        insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
        values (
          v_player.user_id,
          'P_' || substr(replace(v_player.user_id::text, '-', ''), 1, 8),
          1000,
          null
        )
        on conflict (user_id) do nothing;
    end;

    select * into v_profile
    from public.player_profiles pp
    where pp.user_id = v_player.user_id
    for update;
  end if;

  -- Compute room median LP & unified defended LP outcome
  v_room_median_lp := private.compute_ranked_room_median_lp(p_room_id);
  v_calc := private.compute_ranked_lp_outcome(
    p_forfeit_rank,
    greatest(800, coalesce(v_player.lp_before, v_profile.lp, 1000)),
    v_room_median_lp,
    coalesce(v_profile.games_played, 0),
    false
  );

  v_lp_before := (v_calc->>'lp_before')::integer;
  v_base_delta := (v_calc->>'base_delta')::integer;
  v_elo_delta := (v_calc->>'elo_delta')::integer;
  v_shield_applied := coalesce((v_calc->>'shield_applied')::boolean, false);
  v_table_median_int := (v_calc->>'room_median_lp')::integer;
  v_lp_delta := (v_calc->>'lp_delta')::integer;
  v_lp_after := (v_calc->>'lp_after')::integer;
  v_hit_lp_floor := coalesce((v_calc->>'hit_lp_floor')::boolean, false);
  v_next_games := coalesce(v_profile.games_played, 0) + 1;

  -- Early-forfeit detection:
  --   hand_number <= 3 OR remaining stack (chips + active hand bet) >= 50% of 1,000 start chips (500)
  v_is_early_forfeit := (
    coalesce(v_room.hand_number, 0) <= 3
    or (coalesce(v_player.chips, 0) + coalesce(v_player.total_hand_bet, 0)) >= 500
  );

  insert into public.ranked_forfeit_logs (user_id, room_id, is_early_forfeit, created_at)
  values (v_player.user_id, p_room_id, v_is_early_forfeit, v_now)
  on conflict (user_id, room_id) do nothing;

  select count(*)::integer
  into v_early_count_1h
  from public.ranked_forfeit_logs rfl
  where rfl.user_id = v_player.user_id
    and rfl.is_early_forfeit = true
    and rfl.created_at >= v_now - interval '1 hour';

  v_cooldown_until := case
    when v_profile.ranked_cooldown_until is not null and v_profile.ranked_cooldown_until > v_now
      then v_profile.ranked_cooldown_until
    else null
  end;

  if v_is_early_forfeit then
    if v_early_count_1h = 1 then
      v_early_warning := true;
    elsif v_early_count_1h = 2 then
      v_cooldown_minutes := 5;
      v_cooldown_until := greatest(coalesce(v_cooldown_until, v_now), v_now + interval '5 minutes');
    elsif v_early_count_1h = 3 then
      v_cooldown_minutes := 15;
      v_cooldown_until := greatest(coalesce(v_cooldown_until, v_now), v_now + interval '15 minutes');
    elsif v_early_count_1h >= 4 then
      v_cooldown_minutes := 60;
      v_cooldown_until := greatest(coalesce(v_cooldown_until, v_now), v_now + interval '60 minutes');
    end if;
  end if;

  -- Update player_profiles (LP floor >= 800 enforced, NO win ticket / NO Top-Half skill badges)
  update public.player_profiles
  set
    lp = v_lp_after,
    games_played = v_next_games,
    current_win_streak = 0,
    ranked_cooldown_until = v_cooldown_until,
    updated_at = v_now
  where user_id = v_player.user_id;

  -- Step 4-8: Explicitly exclude `first_ranked` ('아레나 입문자') unlock & completion count
  -- on self-forfeit / stale AFK auto-forfeit.
  v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'games_20', v_next_games, v_next_games, 20, true);
  if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'games_20'); end if;

  -- Mark player forfeited/eliminated & settle LP immediately; KEEP `total_hand_bet` intact for pot zero-sum!
  update public.players
  set
    chips = 0,
    is_folded = true,
    is_all_in = false,
    is_eliminated = true,
    is_forfeited = true,
    is_sitting_out = true,
    has_left = true,
    has_acted = true,
    finish_rank = p_forfeit_rank,
    lp_before = v_lp_before,
    lp_base_delta = v_base_delta,
    lp_elo_delta = v_elo_delta,
    lp_shield_applied = v_shield_applied,
    lp_table_avg = v_table_median_int,
    lp_delta = v_lp_delta,
    lp_after = v_lp_after,
    lp_settled = true,
    newly_unlocked_badges = coalesce(v_match_unlocked, '{}'::text[]),
    earned_god_eye_ticket = false,
    god_eye_ticket_capped = false
  where id = v_player.id;

  -- Discard forfeited player's ephemeral match stats & clear their matched queue lock
  delete from public.room_match_stats
  where room_id = p_room_id
    and player_id = v_player.id;

  delete from public.ranked_queue
  where user_id = v_player.user_id
    and matched_room_id = p_room_id
    and status = 'matched';

  return jsonb_build_object(
    'already_settled', false,
    'final_rank', p_forfeit_rank,
    'lp_before', v_lp_before,
    'lp_base_delta', v_base_delta,
    'lp_elo_delta', v_elo_delta,
    'lp_shield_applied', v_shield_applied,
    'lp_table_avg', v_table_median_int,
    'lp_delta', v_lp_delta,
    'lp_after', v_lp_after,
    'applied_lp_delta', v_lp_delta,
    'new_lp', v_lp_after,
    'hit_lp_floor', v_hit_lp_floor,
    'is_early_forfeit', v_is_early_forfeit,
    'early_forfeit_warning', v_early_warning,
    'early_forfeit_count_1h', v_early_count_1h,
    'cooldown_until', v_cooldown_until,
    'cooldown_minutes', v_cooldown_minutes
  );
end;
$$;

revoke all on function private.settle_forfeited_ranked_player_lp(uuid, uuid, integer) from public, anon, authenticated;

-- 2. Update `public.settle_ranked_room_lp` (based on Step 3-10.1 latest):
--    Exclude `first_ranked` unlock & `user_badge_progress` count ONLY for players
--    who ended via self-forfeit or AFK (`is_forfeited`, `is_sitting_out`, `has_left`).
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
  v_is_self_forfeit_or_afk boolean := false;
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
      p.is_sitting_out,
      p.has_left,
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

    v_is_self_forfeit_or_afk := (
      coalesce(v_player.is_forfeited, false)
      or coalesce(v_player.is_sitting_out, false)
      or coalesce(v_player.has_left, false)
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

    -- [Unconditional 1/6] first_ranked ('아레나 입문자')
    -- Step 4-8: Exclude self-forfeit / AFK endings (`is_forfeited`, `is_sitting_out`, `has_left`).
    -- Normal wins, normal eliminations (including 1~2 hand all-in busts), and opponent-AFK
    -- forfeit wins all unlock normally without any hand-count restriction.
    if not v_is_self_forfeit_or_afk then
      v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', 1, 1, 1, false);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;
    end if;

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
