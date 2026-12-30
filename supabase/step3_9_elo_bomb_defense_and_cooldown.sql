-- ============================================================================
-- Step 3-9: Elo-Bomb Anti-Abuse Defense (4 Mathematical Safeguards) +
--           Unified Server LP Calculator + Consecutive Early-Forfeit Cooldown
--
-- Scope & Isolation:
--   - Applies STRICTLY to Official Ranked Online Matches
--     (`rooms.game_mode = 'online' AND rooms.is_ranked = true`).
--   - Private Friendly Rooms (`is_ranked = false`) & Offline Chip Boards
--     (`game_mode = 'offline'`) are 100% unaffected.
--   - Keeps all Zero-Trust RLS policies (`room_match_stats`, `hand_action_events`,
--     `player_hole_cards`, `player_profiles`, `ranked_forfeit_logs`) fully sealed.
--
-- 4 Mathematical Safeguards (Single Unified Calculator `private.compute_ranked_lp_outcome`):
--   [A] Room reference LP = Median (`percentile_cont(0.5)`) across all 6 seats
--       (humans + bots; bot LP null/0 safely falls back to 1000, all >= 800)
--   [B] LP diff clamped strictly to [-250, +250] before Elo adjustment
--   [C] Rank 1 minimum guarantee >= +15 LP; Rank 2 minimum guarantee >= +2 LP (> +1);
--       Rank 3 minimum guarantee >= +2 LP; Max single-match loss capped at -35 LP
--   [D] Hard LP Floor fixed at 800 LP (starting LP = 1000, lowest tier 10 <= 949 LP);
--       existing profiles below 800 LP are safely backfilled to 800 LP.
--
-- Early-Forfeit Cooldown (Zero-Trust):
--   - `public.ranked_forfeit_logs` (RLS enabled, ZERO client access, UNIQUE(user_id, room_id))
--   - `public.player_profiles.ranked_cooldown_until timestamptz`
--   - Early forfeit = `hand_number <= 3` OR `(chips + total_hand_bet) >= 500` (>= 50% of 1000 start)
--   - Rolling 1h escalation: 1x warning only -> 2x 5m -> 3x 15m -> 4x+ 60m
--   - `join_ranked_queue` blocks entry when `ranked_cooldown_until > now()` with
--     `{ status: 'FORFEIT_COOLDOWN', error: 'FORFEIT_COOLDOWN', cooldown_until }`
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 참고: `settle-hand` Edge Function은 변경 없음 (재배포 불필요)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extension & 800 LP Floor Backfill
-- ----------------------------------------------------------------------------

alter table public.player_profiles
  add column if not exists ranked_cooldown_until timestamptz null;

-- Backfill any existing test accounts below the 800 LP floor safely to 800 LP
update public.player_profiles
set
  lp = 800,
  updated_at = now()
where lp < 800;

-- Enforce 800 LP floor at the database constraint level (idempotent)
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.player_profiles'::regclass
      and conname = 'player_profiles_lp_floor_800_check'
  ) then
    alter table public.player_profiles
      add constraint player_profiles_lp_floor_800_check check (lp >= 800);
  end if;
end;
$$;

-- Zero-Trust sealed table tracking official ranked forfeits (NO client access ever)
create table if not exists public.ranked_forfeit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  room_id uuid not null references public.rooms(id) on delete cascade,
  is_early_forfeit boolean not null default false,
  created_at timestamptz not null default now(),
  constraint ranked_forfeit_logs_user_room_unique unique (user_id, room_id)
);

create index if not exists idx_ranked_forfeit_logs_user_early_recent
  on public.ranked_forfeit_logs (user_id, created_at desc)
  where is_early_forfeit = true;

alter table public.ranked_forfeit_logs enable row level security;
revoke all on table public.ranked_forfeit_logs from public, anon, authenticated;
grant select, insert, update, delete on table public.ranked_forfeit_logs to service_role;

-- Drop ANY stray policies on ranked_forfeit_logs so clients can NEVER read/write directly
do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'ranked_forfeit_logs'
  loop
    execute format('drop policy if exists %I on public.ranked_forfeit_logs;', v_pol.policyname);
  end loop;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. Single Unified Server LP Calculator (Shared by Normal End & Forfeit!)
--    - [A] Room Median LP (`private.compute_ranked_room_median_lp`)
--    - [B] LP Diff Clamping [-250, +250]
--    - [C] 1st >= +15 LP, 2nd >= +2 LP (>= +1), 3rd >= +2 LP, Max Loss >= -35 LP
--    - [D] Hard LP Floor = 800 LP (`GREATEST(800, lp_before + final_delta)`)
-- ----------------------------------------------------------------------------

create or replace function private.compute_ranked_room_median_lp(
  p_room_id uuid
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_median numeric;
begin
  select
    percentile_cont(0.5) within group (order by seat_lp)
  into v_median
  from (
    select
      greatest(
        800,
        coalesce(
          p.lp_before,
          case
            when p.is_bot then nullif(p.bot_lp, 0)
            else nullif(pp.lp, 0)
          end,
          1000
        )
      )::numeric as seat_lp
    from public.players p
    left join public.player_profiles pp
      on p.is_bot = false and p.user_id = pp.user_id
    where p.room_id = p_room_id
  ) seat_lps;

  return coalesce(v_median, 1000::numeric);
end;
$$;

revoke all on function private.compute_ranked_room_median_lp(uuid) from public, anon, authenticated;

create or replace function private.compute_ranked_lp_outcome(
  p_rank integer,
  p_lp_before integer,
  p_room_median_lp numeric,
  p_pre_games integer,
  p_is_bot boolean default false
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_lp_table integer[] := array[30, 15, 5, -5, -15, -30];
  v_lp_floor integer := 800;
  v_clamped_rank integer;
  v_safe_lp_before integer;
  v_safe_median numeric;
  v_clamped_diff numeric;
  v_base_delta integer;
  v_elo_delta integer;
  v_raw_delta integer;
  v_adjusted_delta integer;
  v_shield_applied boolean;
  v_final_delta integer;
  v_raw_after integer;
  v_lp_after integer;
  v_lp_delta integer;
  v_hit_floor boolean;
begin
  v_clamped_rank := least(greatest(coalesce(p_rank, 6), 1), array_length(v_lp_table, 1));
  v_safe_lp_before := greatest(v_lp_floor, coalesce(p_lp_before, 1000));
  v_safe_median := greatest(v_lp_floor::numeric, coalesce(p_room_median_lp, v_safe_lp_before::numeric));

  -- [B] Clamp LP difference strictly to [-250, +250] before Elo adjustment
  v_clamped_diff := least(250::numeric, greatest(-250::numeric, v_safe_median - v_safe_lp_before::numeric));

  v_base_delta := v_lp_table[v_clamped_rank];
  -- floor(x + 0.5) matches JS Math.round(x) identically
  v_elo_delta := greatest(-8, least(8, floor((v_clamped_diff / 25.0) + 0.5)::integer));
  v_raw_delta := v_base_delta + v_elo_delta;

  -- [C] 1st >= +15 LP, 2nd >= +2 LP (> +1), 3rd >= +2 LP, 4th..6th clamped to [-35, -2]
  if v_clamped_rank = 1 then
    v_adjusted_delta := greatest(15, v_raw_delta);
  elsif v_clamped_rank = 2 then
    v_adjusted_delta := greatest(2, v_raw_delta);
  elsif v_clamped_rank = 3 then
    v_adjusted_delta := greatest(2, v_raw_delta);
  else
    v_adjusted_delta := greatest(-35, least(-2, v_raw_delta));
  end if;

  -- Beginner 3-Game Shield (humans only, pre_games < 3 blocks negative delta -> 0 LP)
  if not coalesce(p_is_bot, false) and coalesce(p_pre_games, 0) < 3 and v_adjusted_delta < 0 then
    v_shield_applied := true;
    v_final_delta := 0;
  else
    v_shield_applied := false;
    v_final_delta := v_adjusted_delta;
  end if;

  -- [D] Hard LP Floor fixed at 800 LP
  v_raw_after := v_safe_lp_before + v_final_delta;
  v_lp_after := greatest(v_lp_floor, v_raw_after);
  v_lp_delta := v_lp_after - v_safe_lp_before;
  v_hit_floor := (not v_shield_applied) and (v_raw_after < v_lp_floor);

  return jsonb_build_object(
    'lp_floor', v_lp_floor,
    'lp_before', v_safe_lp_before,
    'room_median_lp', floor(v_safe_median + 0.5)::integer,
    'base_delta', v_base_delta,
    'elo_delta', v_elo_delta,
    'adjusted_delta', v_adjusted_delta,
    'shield_applied', v_shield_applied,
    'lp_delta', v_lp_delta,
    'lp_after', v_lp_after,
    'hit_lp_floor', v_hit_floor
  );
end;
$$;

revoke all on function private.compute_ranked_lp_outcome(integer, integer, numeric, integer, boolean)
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Update Lobby Active Ranked Room Lookup: Also Returns `ranked_cooldown_until`
--    so F5 / reload / reconnect always shows exact server cooldown countdown!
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
  v_cooldown_until timestamptz := null;
  v_now timestamptz := pg_catalog.now();
begin
  if v_uid is null then
    return jsonb_build_object(
      'has_active_room', false,
      'room_id', null,
      'room_code', null,
      'alive_count', 0,
      'current_expected_rank', null,
      'ranked_cooldown_until', null,
      'server_now', v_now
    );
  end if;

  select
    case
      when pp.ranked_cooldown_until is not null and pp.ranked_cooldown_until > v_now
        then pp.ranked_cooldown_until
      else null
    end
  into v_cooldown_until
  from public.player_profiles pp
  where pp.user_id = v_uid;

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
      'current_expected_rank', null,
      'ranked_cooldown_until', v_cooldown_until,
      'server_now', v_now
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
    'nickname', v_row.nickname,
    'ranked_cooldown_until', v_cooldown_until,
    'server_now', v_now
  );
end;
$$;

revoke all on function public.get_my_active_ranked_room() from public, anon, authenticated;
grant execute on function public.get_my_active_ranked_room() to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. Update `join_ranked_queue`: Enforce Early-Forfeit Cooldown Server-Side
--    - Blocks entry when `ranked_cooldown_until > now()` and returns
--      `{ status: 'FORFEIT_COOLDOWN', error: 'FORFEIT_COOLDOWN', cooldown_until }`
--    - Friendly rooms & Offline chip boards are NEVER affected.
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
  v_cooldown_until timestamptz := null;
  v_clean_nick text := btrim(coalesce(p_nickname, ''));
  v_profile public.player_profiles%rowtype;
  v_my_row public.ranked_queue%rowtype;
  v_room_code text := null;
  v_active_count integer := 0;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  -- 1. Block queueing if caller still has an unfinished, surviving official ranked match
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

  -- 2. Block queueing if caller is under an active early-forfeit cooldown
  select pp.ranked_cooldown_until
  into v_cooldown_until
  from public.player_profiles pp
  where pp.user_id = v_uid;

  if v_cooldown_until is not null and v_cooldown_until > now() then
    return jsonb_build_object(
      'status', 'FORFEIT_COOLDOWN',
      'error', 'FORFEIT_COOLDOWN',
      'cooldown_until', v_cooldown_until
    );
  end if;

  -- 3. Authoritative server lookup of nickname & LP from public.player_profiles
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
    greatest(800, v_profile.lp),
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
-- 5. Update `private.settle_forfeited_ranked_player_lp`
--    - Calls the SINGLE unified `private.compute_ranked_lp_outcome(...)`!
--    - Records `ranked_forfeit_logs` idempotently (`ON CONFLICT DO NOTHING`)
--    - Computes rolling 1h early-forfeit count & escalating `ranked_cooldown_until`:
--      1x warning only -> 2x 5m -> 3x 15m -> 4x+ 60m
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

-- ----------------------------------------------------------------------------
-- 6. Update `public.forfeit_ranked_match`: Propagate All New Cooldown & Floor Fields
--    (`applied_lp_delta`, `new_lp`, `hit_lp_floor`, `cooldown_until`,
--     `cooldown_minutes`, `early_forfeit_count_1h`, `early_forfeit_warning`)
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
$$;

revoke all on function public.forfeit_ranked_match(uuid) from public, anon, authenticated;
grant execute on function public.forfeit_ranked_match(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 7. Update `public.settle_ranked_room_lp`: Uses the EXACT Same Unified
--    `private.compute_ranked_room_median_lp` + `private.compute_ranked_lp_outcome`!
--    - Skips already-settled forfeited players (`lp_settled = true`)
--    - Preserves Step 3-7.1 `ice_heart` sniper rework, Top-Half cut, Daily Ticket,
--      and all 18 official badges identically!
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
        finish_rank = coalesce(v_player.existing_finish_rank, v_player.resolved_rank),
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
    v_is_top_half := (not coalesce(v_player.is_forfeited, false)) and (v_player.resolved_rank <= v_top_half_cutoff);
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
    'top_half_cutoff', v_top_half_cutoff
  );
end;
$$;

revoke all on function public.settle_ranked_room_lp(uuid) from public, anon, authenticated;
grant execute on function public.settle_ranked_room_lp(uuid) to service_role;
