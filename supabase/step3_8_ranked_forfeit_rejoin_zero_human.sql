-- ============================================================================
-- Step 3-8: Official Ranked Disconnect Grace, Explicit Forfeit LP Settlement
--           & Zero-Human Instant Room Termination (Zero-Trust Server Rules)
--
-- Scope & Isolation:
--   - Applies STRICTLY to Official Ranked Online Matches
--     (`rooms.game_mode = 'online' AND rooms.is_ranked = true`).
--   - Private Friendly Rooms (`is_ranked = false`) & Offline Chip Boards
--     (`game_mode = 'offline'`) are 100% unaffected.
--   - Keeps `public.room_match_stats`, `public.hand_action_events`,
--     `public.player_hole_cards`, and `public.player_profiles` Zero-Trust RLS
--     policies completely intact.
--
-- Key Components:
--   1. `players.is_forfeited` + `players.lp_settled` columns (per-player LP idempotency)
--   2. `public.get_my_active_ranked_room()` (returns room_id, alive_count,
--      current_expected_rank; `get_active_ranked_room()` delegates to it)
--   3. `public.join_ranked_queue()` blocks queueing while caller has an
--      unfinished active ranked match & returns `room_id`
--   4. `public.rejoin_ranked_room()` blocks rejoining already forfeited/eliminated rows
--   5. `private.settle_single_ranked_player_lp()` (exact 6-player LP + table-avg Elo
--      + Beginner 3-Game Shield; forfeits strictly excluded from win ticket &
--      Top-Half skill badges!)
--   6. `public.settle_ranked_room_lp()` (skips already `lp_settled = true` forfeited
--      humans so LP is NEVER double-deducted; preserves Step 3-7.1 ice_heart sniper
--      rework & all 18 badges)
--   7. `public.check_and_finalize_ranked_zero_human_end(p_room_id, p_reason)`
--      (instant finish when surviving humans == 0 -> ranks remaining AI bots 1..K
--      by chips DESC, seat_index ASC, preserves natural-bust human rank/LP/badges!)
--   8. `public.forfeit_ranked_match(p_room_id)` (FOR UPDATE idempotent explicit
--      forfeit -> worst alive rank + immediate LP settlement + dead-money pot
--      preservation + safe mid-hand turn handoff + instant zero-human check!)
--   9. `public.settle_online_hand()` + `public.check_and_finalize_forfeit_victory()`
--      + `public.leave_online_room()` hardened to enforce Zero-Trust forfeit rules.
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 참고: `settle-hand` Edge Function은 변경 없음 (재배포 불필요)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extension: Per-Player Forfeit & LP Settlement Idempotency Flags
-- ----------------------------------------------------------------------------

alter table public.players
  add column if not exists is_forfeited boolean not null default false,
  add column if not exists lp_settled boolean not null default false;

-- Backfill `players.lp_settled = true` for already-settled finished ranked rooms
-- so historical rows remain completely consistent.
update public.players p
set lp_settled = true
from public.rooms r
where p.room_id = r.id
  and r.is_ranked = true
  and r.lp_settled = true
  and p.lp_settled = false;

-- ----------------------------------------------------------------------------
-- 2. Active Ranked Room Lookup (`get_my_active_ranked_room`)
--    - Simple tab close / crash keeps seat alive (`chips > 0`, `finish_rank IS NULL`,
--      `is_eliminated = false`, `is_forfeited = false`) so player can return.
--    - Natural bust OR explicit forfeit immediately releases lock.
-- ----------------------------------------------------------------------------

create or replace function public.get_my_active_ranked_room()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row record;
  v_alive_count integer := 0;
begin
  if v_uid is null then
    return jsonb_build_object(
      'has_active_room', false,
      'room_id', null,
      'room_code', null,
      'alive_count', 0,
      'current_expected_rank', null
    );
  end if;

  select
    r.id as room_id,
    r.code as room_code,
    r.status as room_status,
    p.is_sitting_out,
    p.has_left,
    p.nickname
  into v_row
  from public.players p
  join public.rooms r on r.id = p.room_id
  where p.user_id = v_uid
    and p.is_bot = false
    and r.game_mode = 'online'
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
  order by r.updated_at desc
  limit 1;

  if not found then
    return jsonb_build_object(
      'has_active_room', false,
      'room_id', null,
      'room_code', null,
      'alive_count', 0,
      'current_expected_rank', null
    );
  end if;

  select count(*)
  into v_alive_count
  from public.players p
  where p.room_id = v_row.room_id
    and p.is_eliminated = false
    and p.is_forfeited = false
    and p.finish_rank is null
    and (
      v_row.room_status = 'waiting'
      or p.chips > 0
      or p.total_hand_bet > 0
      or p.is_all_in = true
    );

  return jsonb_build_object(
    'has_active_room', true,
    'room_id', v_row.room_id,
    'room_code', v_row.room_code,
    'room_status', v_row.room_status,
    'alive_count', greatest(1, v_alive_count),
    'current_expected_rank', greatest(1, v_alive_count),
    'is_sitting_out', v_row.is_sitting_out,
    'has_left', v_row.has_left,
    'nickname', v_row.nickname
  );
end;
$$;

revoke all on function public.get_my_active_ranked_room() from public, anon, authenticated;
grant execute on function public.get_my_active_ranked_room() to authenticated, service_role;

-- Backwards-compatible alias delegating strictly to `get_my_active_ranked_room()`
create or replace function public.get_active_ranked_room()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.get_my_active_ranked_room();
end;
$$;

revoke all on function public.get_active_ranked_room() from public, anon, authenticated;
grant execute on function public.get_active_ranked_room() to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Block New Ranked Queue Entry While Caller Has an Active Ranked Room
-- ----------------------------------------------------------------------------

create or replace function public.join_ranked_queue(
  p_nickname text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_active jsonb;
  v_clean_nick text := btrim(coalesce(p_nickname, ''));
  v_profile public.player_profiles%rowtype;
  v_my_row public.ranked_queue%rowtype;
  v_room_code text := null;
  v_active_count integer := 0;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  -- Server-side lock: block queueing whenever caller still has an unfinished,
  -- surviving official ranked match (return room_id + alive/expected rank)
  v_active := public.get_my_active_ranked_room();
  if coalesce((v_active->>'has_active_room')::boolean, false) then
    return jsonb_build_object(
      'status', 'ACTIVE_RANKED_ROOM',
      'room_id', v_active->>'room_id',
      'room_code', v_active->>'room_code',
      'alive_count', coalesce((v_active->>'alive_count')::integer, 0),
      'current_expected_rank', (v_active->>'current_expected_rank')::integer
    );
  end if;

  -- Authoritative server lookup of nickname & LP from public.player_profiles
  select * into v_profile
  from public.player_profiles
  where user_id = v_uid;

  if not found then
    if char_length(v_clean_nick) < 2
      or char_length(v_clean_nick) > 12
      or v_clean_nick ~ '[[:cntrl:]]'
      or regexp_replace(v_clean_nick, '[[:space:]]+', '', 'g') = '' then
      raise exception 'INVALID_NICKNAME';
    end if;

    begin
      insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
      values (v_uid, v_clean_nick, 1000, null)
      returning * into v_profile;
    exception
      when unique_violation then
        select * into v_profile
        from public.player_profiles
        where user_id = v_uid;

        if not found then
          raise exception 'DUPLICATE_NICKNAME';
        end if;
    end;
  end if;

  -- Serialize upsert + match check under the same advisory lock
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('holdem_ranked_queue_match'));

  insert into public.ranked_queue (
    user_id,
    nickname,
    lp,
    status,
    matched_room_id,
    joined_at,
    last_seen_at
  )
  values (
    v_uid,
    v_profile.nickname,
    v_profile.lp,
    'waiting',
    null,
    now(),
    now()
  )
  on conflict (user_id) do update
    set
      nickname = excluded.nickname,
      lp = excluded.lp,
      status = 'waiting',
      matched_room_id = null,
      joined_at = now(),
      last_seen_at = now();

  perform public.try_match_ranked_queue();

  select * into v_my_row
  from public.ranked_queue
  where user_id = v_uid;

  select count(*)
  into v_active_count
  from public.ranked_queue
  where status = 'waiting';

  if v_my_row.user_id is not null and v_my_row.status = 'matched' and v_my_row.matched_room_id is not null then
    select code into v_room_code
    from public.rooms
    where id = v_my_row.matched_room_id;

    return jsonb_build_object(
      'status', 'matched',
      'active_count', v_active_count,
      'matched_room_id', v_my_row.matched_room_id,
      'matched_room_code', v_room_code,
      'wait_seconds', greatest(0, floor(extract(epoch from (now() - v_my_row.joined_at)))::integer)
    );
  end if;

  return jsonb_build_object(
    'status', coalesce(v_my_row.status, 'not_in_queue'),
    'active_count', v_active_count,
    'matched_room_id', null,
    'matched_room_code', null,
    'wait_seconds', case when v_my_row.joined_at is not null then greatest(0, floor(extract(epoch from (now() - v_my_row.joined_at)))::integer) else 0 end
  );
end;
$$;

revoke all on function public.join_ranked_queue(text) from public, anon, authenticated;
grant execute on function public.join_ranked_queue(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Rejoin Ranked Room Guard (Reject Already Forfeited/Eliminated Callers)
-- ----------------------------------------------------------------------------

create or replace function public.rejoin_ranked_room(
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
  v_host_user_id uuid;
  v_host_inactive boolean := false;
  v_active_count integer := 0;
  v_next_solo_hands integer;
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

  if not v_room.is_ranked then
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

  if v_room.status = 'finished' then
    return jsonb_build_object(
      'rejoined', false,
      'reason', 'ROOM_FINISHED',
      'room_id', v_room.id,
      'room_code', v_room.code
    );
  end if;

  if v_player.is_forfeited or v_player.is_eliminated or v_player.finish_rank is not null then
    return jsonb_build_object(
      'rejoined', false,
      'reason', 'ALREADY_ELIMINATED',
      'room_id', v_room.id,
      'room_code', v_room.code
    );
  end if;

  update public.players
  set
    has_left = false,
    is_sitting_out = false,
    consecutive_timeouts = 0
  where id = v_player.id
  returning * into v_player;

  v_host_user_id := v_room.host_user_id;
  select (p.is_sitting_out or p.has_left or p.is_eliminated or p.is_forfeited)
  into v_host_inactive
  from public.players p
  where p.room_id = p_room_id
    and p.user_id = v_room.host_user_id
    and p.is_bot = false;

  if not found or coalesce(v_host_inactive, true) then
    v_host_user_id := v_uid;
  end if;

  select count(*)
  into v_active_count
  from public.players p
  where p.room_id = p_room_id
    and p.is_eliminated = false
    and p.is_forfeited = false
    and (p.chips > 0 or p.total_hand_bet > 0 or p.is_all_in = true)
    and p.is_sitting_out = false
    and p.has_left = false;

  v_next_solo_hands := case when v_active_count >= 2 then 0 else v_room.solo_active_hands end;

  v_next_deadline := v_room.turn_deadline_at;
  if v_room.status = 'playing'
    and v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index
    and not v_player.is_eliminated
    and not v_player.is_folded
    and not v_player.is_all_in then
    v_next_deadline := now() + make_interval(secs => coalesce(v_room.turn_timer_seconds, 25));
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
    solo_active_hands = v_next_solo_hands,
    turn_deadline_at = v_next_deadline,
    last_action_text = v_player.nickname || '님이 랭크 게임에 복귀했습니다.',
    updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'rejoined', true,
    'room_id', v_room.id,
    'room_code', v_room.code,
    'nickname', v_player.nickname
  );
end;
$$;

revoke all on function public.rejoin_ranked_room(uuid) from public, anon, authenticated;
grant execute on function public.rejoin_ranked_room(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Internal Helper: Immediate Single-Player Forfeit LP Settlement
--    - Runs strictly inside an existing `rooms FOR UPDATE` lock (never callable
--      directly from client roles).
--    - Uses exact 6-player LP table + table-avg Elo + Beginner 3-Game Shield.
--    - Strictly excludes forfeited player from daily win ticket & all Top-Half
--      skill badges (`bluff_master`, `ice_heart`, `allin_winner_10`,
--      `table_reaper`, `hero_call`, `hero_fold`, `seven_two_curse`, `river_miracle`)
--      as well as `first_win` / `phoenix` / `win_streak_3`.
-- ----------------------------------------------------------------------------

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
  v_lp_table integer[] := array[30, 15, 5, -5, -15, -30];
  v_player public.players%rowtype;
  v_profile public.player_profiles%rowtype;
  v_fallback_nick text;
  v_total_players integer := 0;
  v_total_lp_sum numeric := 0;
  v_seat record;
  v_seat_lp integer;
  v_lp_before integer := 1000;
  v_opp_avg_lp numeric := 1000;
  v_table_avg_int integer := 1000;
  v_clamped_rank integer;
  v_base_delta integer;
  v_elo_delta integer;
  v_adjusted_delta integer;
  v_pre_games integer;
  v_shield_applied boolean;
  v_final_delta integer;
  v_lp_after integer;
  v_lp_delta integer;
  v_next_games integer;
  v_match_unlocked text[] := '{}'::text[];
  v_did_unlock boolean;
begin
  select * into v_player
  from public.players
  where id = p_player_id
    and room_id = p_room_id
  for update;

  if not found or v_player.is_bot or v_player.user_id is null then
    raise exception 'INVALID_FORFEIT_PLAYER';
  end if;

  -- Per-player idempotency: never deduct LP twice
  if v_player.lp_settled = true then
    return jsonb_build_object(
      'already_settled', true,
      'final_rank', v_player.finish_rank,
      'lp_before', v_player.lp_before,
      'lp_base_delta', v_player.lp_base_delta,
      'lp_elo_delta', v_player.lp_elo_delta,
      'lp_shield_applied', v_player.lp_shield_applied,
      'lp_table_avg', v_player.lp_table_avg,
      'lp_delta', v_player.lp_delta,
      'lp_after', v_player.lp_after
    );
  end if;

  -- Ensure profile row exists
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

  -- Compute table average LP from pre-match snapshots (`coalesce(p.lp_before, live LP)`)
  for v_seat in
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
    v_seat_lp := coalesce(
      v_seat.lp_before,
      case when v_seat.is_bot then v_seat.bot_lp else v_seat.profile_lp end,
      1000
    );
    v_total_players := v_total_players + 1;
    v_total_lp_sum := v_total_lp_sum + v_seat_lp;
    if v_seat.id = v_player.id then
      v_lp_before := v_seat_lp;
    end if;
  end loop;

  if v_total_players > 1 then
    v_opp_avg_lp := (v_total_lp_sum - v_lp_before)::numeric / (v_total_players - 1)::numeric;
  else
    v_opp_avg_lp := v_lp_before::numeric;
  end if;
  v_table_avg_int := floor(v_opp_avg_lp + 0.5)::integer;

  v_clamped_rank := least(greatest(coalesce(p_forfeit_rank, v_total_players, 6), 1), array_length(v_lp_table, 1));
  v_base_delta := v_lp_table[v_clamped_rank];
  v_elo_delta := greatest(-8, least(8, floor(((v_opp_avg_lp - v_lp_before::numeric) / 25.0) + 0.5)::integer));

  if v_clamped_rank <= 3 then
    v_adjusted_delta := greatest(2, v_base_delta + v_elo_delta);
  else
    v_adjusted_delta := least(-2, v_base_delta + v_elo_delta);
  end if;

  v_pre_games := coalesce(v_profile.games_played, 0);
  if v_pre_games < 3 and v_adjusted_delta < 0 then
    v_shield_applied := true;
    v_final_delta := 0;
  else
    v_shield_applied := false;
    v_final_delta := v_adjusted_delta;
  end if;

  v_lp_after := greatest(0, v_lp_before + v_final_delta);
  v_lp_delta := v_lp_after - v_lp_before;
  v_next_games := v_pre_games + 1;

  -- Forfeit NEVER grants 1st-place win, win streak, daily God-Eye ticket, or Top-Half skill badges
  update public.player_profiles
  set
    lp = v_lp_after,
    games_played = v_next_games,
    current_win_streak = 0,
    updated_at = now()
  where user_id = v_player.user_id;

  -- Participation milestones only (explicitly excludes win/Top-Half/skill badges)
  v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', least(v_next_games, 1), 1, 1, false);
  if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;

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
    lp_table_avg = v_table_avg_int,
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
    'lp_table_avg', v_table_avg_int,
    'lp_delta', v_lp_delta,
    'lp_after', v_lp_after
  );
end;
$$;

revoke all on function private.settle_forfeited_ranked_player_lp(uuid, uuid, integer) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Upgrade `settle_ranked_room_lp`:
--    - Skips any human already settled via `forfeit_ranked_match` (`lp_settled = true`)
--      so LP & games_played are NEVER double-counted!
--    - Uses `coalesce(p.lp_before, ...)` so table-avg Elo remains faithful to
--      pre-match seat LPs even if a player forfeited mid-match.
--    - Preserves Step 3-7.1 `ice_heart` sniper rework, Step 3-6 Elo & Shield,
--      Daily God-Eye ticket, and all 18 official badges identically!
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
  v_lp_table integer[] := array[30, 15, 5, -5, -15, -30];
  v_total_players integer := 0;
  v_top_half_cutoff integer := 1;
  v_is_top_half boolean := false;
  v_missing record;
  v_fallback_nick text;
  v_player record;
  v_profile public.player_profiles%rowtype;
  v_stats jsonb;
  v_pre_lps jsonb := '{}'::jsonb;
  v_total_lp_sum numeric := 0;
  v_seat_lp integer;
  v_opp_avg_lp numeric;
  v_table_avg_int integer;
  v_lp_before integer;
  v_pre_games integer;
  v_base_delta integer;
  v_elo_delta integer;
  v_adjusted_delta integer;
  v_shield_applied boolean;
  v_final_delta integer;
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

  -- Snapshot pre-settlement LP of ALL seated participants (preserving pre-match lp_before
  -- for any player who already forfeited mid-match!)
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
    v_seat_lp := coalesce(
      v_player.lp_before,
      case when v_player.is_bot then v_player.bot_lp else v_player.profile_lp end,
      1000
    );
    v_pre_lps := jsonb_set(v_pre_lps, array[v_player.id::text], to_jsonb(v_seat_lp), true);
    v_total_lp_sum := v_total_lp_sum + v_seat_lp;
  end loop;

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

    v_lp_before := coalesce((v_pre_lps->>(v_player.id::text))::integer, 1000);

    if v_total_players > 1 then
      v_opp_avg_lp := (v_total_lp_sum - v_lp_before)::numeric / (v_total_players - 1)::numeric;
    else
      v_opp_avg_lp := v_lp_before::numeric;
    end if;
    v_table_avg_int := floor(v_opp_avg_lp + 0.5)::integer;

    v_base_delta := v_lp_table[least(greatest(v_player.resolved_rank, 1), array_length(v_lp_table, 1))];
    v_elo_delta := greatest(-8, least(8, floor(((v_opp_avg_lp - v_lp_before::numeric) / 25.0) + 0.5)::integer));

    if v_player.resolved_rank <= 3 then
      v_adjusted_delta := greatest(2, v_base_delta + v_elo_delta);
    else
      v_adjusted_delta := least(-2, v_base_delta + v_elo_delta);
    end if;

    -- AI bots: NEVER touch player_profiles, user_badges, user_badge_progress, or tickets!
    if v_player.is_bot or v_player.user_id is null then
      v_lp_after := greatest(0, v_lp_before + v_adjusted_delta);
      v_lp_delta := v_lp_after - v_lp_before;

      update public.players
      set
        finish_rank = coalesce(v_player.existing_finish_rank, v_player.resolved_rank),
        lp_before = v_lp_before,
        lp_base_delta = v_base_delta,
        lp_elo_delta = v_elo_delta,
        lp_shield_applied = false,
        lp_table_avg = v_table_avg_int,
        lp_delta = v_lp_delta,
        lp_after = v_lp_after,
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
    v_is_top_half := (not coalesce(v_player.is_forfeited, false)) and (v_player.resolved_rank <= v_top_half_cutoff);
    v_pre_games := coalesce(v_profile.games_played, 0);

    if v_pre_games < 3 and v_adjusted_delta < 0 then
      v_shield_applied := true;
      v_final_delta := 0;
    else
      v_shield_applied := false;
      v_final_delta := v_adjusted_delta;
    end if;

    v_lp_after := greatest(0, v_lp_before + v_final_delta);
    v_lp_delta := v_lp_after - v_lp_before;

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

    if v_player.resolved_rank = 1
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
    -- Match-End Batch Flush of ALL 17 Gameplay Badges (with Top-Half Cut!)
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

    -- [Top-Rank 2/4] phoenix
    if v_player.resolved_rank = 1 and not coalesce(v_player.is_forfeited, false) and v_dipped_5bb then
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
      finish_rank = coalesce(v_player.existing_finish_rank, v_player.resolved_rank),
      lp_before = v_lp_before,
      lp_base_delta = v_base_delta,
      lp_elo_delta = v_elo_delta,
      lp_shield_applied = v_shield_applied,
      lp_table_avg = v_table_avg_int,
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
    'top_half_cutoff', v_top_half_cutoff
  );
end;
$$;

revoke all on function public.settle_ranked_room_lp(uuid) from public, anon, authenticated;
grant execute on function public.settle_ranked_room_lp(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 7. Zero-Human Instant End Guard (`check_and_finalize_ranked_zero_human_end`)
--    - Runs immediately after `forfeit_ranked_match` AND after `settle_online_hand`.
--    - The instant surviving humans == 0 (natural bust or explicit forfeit):
--      a) Ranks remaining alive AI bots 1..K by `chips DESC, seat_index ASC`
--         WITHOUT touching any already-busted or already-forfeited human's rank!
--      b) Immediately switches room to `status = 'finished'` (0 ghost AI hands!)
--      c) Executes `settle_ranked_room_lp(p_room_id)` so natural-bust humans get
--         full LP + badges + FinalStandings, while already-forfeited humans
--         (`lp_settled = true`) are safely skipped!
--    - NOTE: Simple browser close / disconnect leaves human seat alive (`chips > 0`,
--      `is_forfeited = false`, `is_eliminated = false`) so it does NOT trigger this.
-- ----------------------------------------------------------------------------

-- Drop old 1-arg overload cleanly before defining 2-arg version (with default)
drop function if exists public.check_and_finalize_ranked_zero_human_end(uuid);

create or replace function public.check_and_finalize_ranked_zero_human_end(
  p_room_id uuid,
  p_reason text default 'normal'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.rooms%rowtype;
  v_surviving_humans integer := 0;
  v_surviving_bots integer := 0;
  v_runner record;
  v_rank integer := 1;
  v_finish_reason text;
begin
  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    return jsonb_build_object('finished', false, 'reason', 'ROOM_NOT_FOUND');
  end if;

  if v_room.game_mode <> 'online' or v_room.is_ranked <> true or v_room.status <> 'playing' then
    return jsonb_build_object('finished', false, 'reason', 'NOT_RANKED_PLAYING');
  end if;

  select
    count(*) filter (
      where is_bot = false
        and is_eliminated = false
        and is_forfeited = false
        and finish_rank is null
        and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
    ),
    count(*) filter (
      where is_bot = true
        and is_eliminated = false
        and is_forfeited = false
        and finish_rank is null
        and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
    )
  into
    v_surviving_humans,
    v_surviving_bots
  from public.players
  where room_id = p_room_id;

  if v_surviving_humans > 0 then
    return jsonb_build_object('finished', false, 'reason', 'HUMANS_STILL_PLAYING');
  end if;

  -- Refund any mid-hand bets strictly to still-surviving seats before sorting chips DESC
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

  -- Assign remaining top ranks 1..K to surviving bots by chips DESC, seat_index ASC
  -- (Never overwrites naturally busted or forfeited humans who already have finish_rank!)
  v_rank := 1;
  for v_runner in
    select id
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_forfeited = false
      and finish_rank is null
    order by chips desc, seat_index asc
  loop
    update public.players
    set
      is_eliminated = (v_rank > 1),
      is_folded = (v_rank > 1),
      is_all_in = false,
      finish_rank = v_rank
    where id = v_runner.id;

    v_rank := v_rank + 1;
  end loop;

  v_finish_reason := case
    when p_reason in ('normal', 'forfeit_leave', 'forfeit_afk', 'all_inactive') then p_reason
    else 'normal'
  end;

  update public.rooms
  set
    status = 'finished',
    street = 'showdown',
    pot = 0,
    current_bet = 0,
    current_turn_seat = null,
    turn_deadline_at = null,
    finish_reason = v_finish_reason,
    last_action_text = '공식 랭크전이 종료되었습니다.',
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  perform public.settle_ranked_room_lp(p_room_id);

  return jsonb_build_object(
    'finished', true,
    'finish_reason', v_finish_reason,
    'surviving_bots_ranked', v_surviving_bots
  );
end;
$$;

revoke all on function public.check_and_finalize_ranked_zero_human_end(uuid, text) from public, anon, authenticated;
grant execute on function public.check_and_finalize_ranked_zero_human_end(uuid, text) to service_role;

-- ----------------------------------------------------------------------------
-- 8. Explicit Ranked Forfeit RPC (`public.forfeit_ranked_match(p_room_id uuid)`)
--    - FOR UPDATE room lock + strict per-player idempotency (zero double deduction)
--    - Worst alive rank (`alive_count`) immediately finalized + LP immediately settled
--    - Keeps dead-money `total_hand_bet` in pot for ongoing multi-human hands
--    - Safely hands off turn / advances street / enters showdown so table never stalls
--    - Immediately executes Zero-Human End check (and 1-survivor finish check)
-- ----------------------------------------------------------------------------

create or replace function public.forfeit_ranked_match(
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
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_action_text text;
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
      'lp_after', v_player.lp_after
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

  -- Atomically assign worst alive rank, zero chips (preserving dead-money total_hand_bet),
  -- mark folded/eliminated/forfeited, and immediately settle LP (NO ticket / NO Top-Half badges)
  v_lp_res := private.settle_forfeited_ranked_player_lp(p_room_id, v_player.id, v_forfeit_rank);

  -- Immediately check [C]: 0 surviving humans -> finish room immediately without ghost AI hands!
  v_zero_end := public.check_and_finalize_ranked_zero_human_end(p_room_id, 'forfeit_leave');
  if coalesce((v_zero_end->>'finished')::boolean, false) then
    return jsonb_build_object(
      'forfeited', true,
      'already_settled', coalesce((v_lp_res->>'already_settled')::boolean, false),
      'room_id', p_room_id,
      'room_finished', true,
      'final_rank', (v_lp_res->>'final_rank')::integer,
      'finish_rank', (v_lp_res->>'final_rank')::integer,
      'lp_before', (v_lp_res->>'lp_before')::integer,
      'lp_base_delta', (v_lp_res->>'lp_base_delta')::integer,
      'lp_elo_delta', (v_lp_res->>'lp_elo_delta')::integer,
      'lp_shield_applied', coalesce((v_lp_res->>'lp_shield_applied')::boolean, false),
      'lp_delta', (v_lp_res->>'lp_delta')::integer,
      'lp_after', (v_lp_res->>'lp_after')::integer
    );
  end if;

  -- Check if only 1 total survivor remains in the match (e.g., 2 humans -> 1 human left wins 1st!)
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

    return jsonb_build_object(
      'forfeited', true,
      'already_settled', coalesce((v_lp_res->>'already_settled')::boolean, false),
      'room_id', p_room_id,
      'room_finished', true,
      'final_rank', (v_lp_res->>'final_rank')::integer,
      'finish_rank', (v_lp_res->>'final_rank')::integer,
      'lp_before', (v_lp_res->>'lp_before')::integer,
      'lp_base_delta', (v_lp_res->>'lp_base_delta')::integer,
      'lp_elo_delta', (v_lp_res->>'lp_elo_delta')::integer,
      'lp_shield_applied', coalesce((v_lp_res->>'lp_shield_applied')::boolean, false),
      'lp_delta', (v_lp_res->>'lp_delta')::integer,
      'lp_after', (v_lp_res->>'lp_after')::integer
    );
  end if;

  -- Multi-human match continues (>= 1 surviving human AND >= 2 total survivors):
  -- Transfer host if needed, and ensure current hand / turn NEVER stalls!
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

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_action_text := v_player.nickname || ' 기권 (' || v_forfeit_rank::text || '위 확정)';

  if v_room.status = 'playing' then
    select count(*)
    into v_contender_count
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false;

    -- Case 1: Mid-hand fold left <= 1 non-folded contender -> immediately enter showdown for settlement!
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

    -- Case 2: It was caller's active turn -> hand off turn / advance street / enter showdown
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

          v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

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

    -- Case 3: Rare corner — caller was the sole contender in unsettled showdown -> refund cleanly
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

    -- Case 4: Not caller's turn and 2+ contenders remain -> hand continues smoothly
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

  return jsonb_build_object(
    'forfeited', true,
    'already_settled', coalesce((v_lp_res->>'already_settled')::boolean, false),
    'room_id', p_room_id,
    'room_finished', false,
    'final_rank', (v_lp_res->>'final_rank')::integer,
    'finish_rank', (v_lp_res->>'final_rank')::integer,
    'lp_before', (v_lp_res->>'lp_before')::integer,
    'lp_base_delta', (v_lp_res->>'lp_base_delta')::integer,
    'lp_elo_delta', (v_lp_res->>'lp_elo_delta')::integer,
    'lp_shield_applied', coalesce((v_lp_res->>'lp_shield_applied')::boolean, false),
    'lp_delta', (v_lp_res->>'lp_delta')::integer,
    'lp_after', (v_lp_res->>'lp_after')::integer
  );
end;
$$;

revoke all on function public.forfeit_ranked_match(uuid) from public, anon, authenticated;
grant execute on function public.forfeit_ranked_match(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 9. Update `settle_online_hand` & `check_and_finalize_forfeit_victory` & `leave_online_room`
--    - `settle_online_hand`: calls `check_and_finalize_ranked_zero_human_end(p_room_id, 'normal')`
--      immediately after natural bust eliminations so 0-human ranked rooms finish in the
--      same atomic transaction with full LP + badge + FinalStandings settlement!
--    - `leave_online_room`: keeps Friendly & Waiting room behavior 100% intact; for Official
--      Ranked playing rooms, allows already-eliminated spectators to exit freely and blocks
--      living players from bypassing `forfeit_ranked_match`.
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
  v_prev_start_chips integer := null;
  v_prev_rank integer := null;
  v_assigned_rank integer;
  v_next_status text;
  v_next_finish_reason text;
  v_bot_end jsonb;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_bb integer;
  v_board_len integer;
  v_p record;
  v_cur_stats jsonb;
  v_next_stats jsonb;
  v_prev_consec integer;
  v_prev_snipe integer;
  v_next_consec integer;
  v_next_snipe integer;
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

  -- Record hands_played, dipped_below_5bb, and Ice Heart sniper tracking into SEALED room_match_stats
  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];
  v_board_len := coalesce(cardinality(v_room.community_cards), 0);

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
    v_vpip_preflop := (
      coalesce((v_cur_stats->>'last_preflop_vpip_hand')::integer, -1) = p_hand_number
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

    v_next_stats := v_cur_stats
      || jsonb_build_object(
        'hands_played',
        coalesce((v_cur_stats->>'hands_played')::integer, 0) + 1,
        'consecutive_preflop_folds',
        v_next_consec,
        'ice_heart_snipe_count',
        v_next_snipe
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

  for v_elim in
    select id, hand_start_chips
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_forfeited = false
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

-- Update `check_and_finalize_forfeit_victory` to use the 2-arg `check_and_finalize_ranked_zero_human_end`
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
  v_bot_end jsonb;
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

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    return jsonb_build_object('finished', false, 'reason', 'ROOM_NOT_FOUND');
  end if;

  if v_room.game_mode <> 'online' or v_room.status <> 'playing' then
    return jsonb_build_object('finished', false, 'reason', 'NOT_ACTIVE_ONLINE_GAME');
  end if;

  if v_room.is_ranked = false then
    v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
    if coalesce((v_bot_end->>'finished')::boolean, false) then
      return v_bot_end;
    end if;
  else
    v_bot_end := public.check_and_finalize_ranked_zero_human_end(p_room_id, 'normal');
    if coalesce((v_bot_end->>'finished')::boolean, false) then
      return v_bot_end;
    end if;
  end if;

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
    and is_forfeited = false
    and (chips > 0 or total_hand_bet > 0 or is_all_in = true);

  if v_survivor_count <= 1 then
    return jsonb_build_object('finished', false, 'reason', 'SINGLE_OR_NO_SURVIVOR');
  end if;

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
    select * into v_winner
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_forfeited = false
      and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
      and is_sitting_out = false
      and has_left = false
    order by seat_index asc
    limit 1
    for update;

    v_rank := 2;
    for v_runner in
      select id
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and is_forfeited = false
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
      host_user_id = coalesce(v_winner.user_id, v_room.host_user_id),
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

    if v_room.is_ranked then
      perform public.settle_ranked_room_lp(p_room_id);
    end if;

    return jsonb_build_object(
      'finished', true,
      'finish_reason', v_finish_reason,
      'winner_user_id', v_winner.user_id
    );
  else
    update public.players
    set
      chips = chips + total_hand_bet,
      current_bet = 0,
      total_hand_bet = 0
    where room_id = p_room_id
      and is_eliminated = false
      and is_forfeited = false;

    v_rank := 1;
    for v_runner in
      select id
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and is_forfeited = false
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

    if v_room.is_ranked then
      perform public.settle_ranked_room_lp(p_room_id);
    end if;

    return jsonb_build_object(
      'finished', true,
      'finish_reason', 'all_inactive'
    );
  end if;
end;
$$;

revoke all on function public.check_and_finalize_forfeit_victory(uuid) from public, anon, authenticated;
grant execute on function public.check_and_finalize_forfeit_victory(uuid) to authenticated, service_role;

-- Harden `leave_online_room`:
--   - Friendly & Waiting rooms: 100% preserved existing behavior.
--   - Official Ranked playing rooms: eliminated spectators exit cleanly; surviving players
--     MUST use `forfeit_ranked_match` (prevents bypassing immediate LP penalty via DevTools).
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
$$;

revoke all on function public.leave_online_room(uuid) from public, anon, authenticated;
grant execute on function public.leave_online_room(uuid) to authenticated;
