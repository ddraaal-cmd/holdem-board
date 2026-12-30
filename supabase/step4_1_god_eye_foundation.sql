-- ============================================================================
-- Phase 4 / Step 4-1: AI God's Eye (AI 신의 시선) Foundation
--   - Tables: `match_hand_logs`, `match_god_eye_reports`, `god_eye_unlocks`,
--             `hand_telemetry_events` (ephemeral 4-street action buffer)
--   - Profile columns: `god_eye_daily_free_used`, `god_eye_daily_free_date`
--     (strictly separate from existing `god_eye_tickets` & `last_first_win_reward_date`)
--   - Zero-Trust RLS: ALL 4 tables completely closed to `anon` & `authenticated`
--   - 14-day raw log retention `pg_cron` job (`0 18 * * *` UTC = 03:00 KST daily)
--   - 4 Server RPCs:
--       1) `public.get_my_god_eye_quota()` (authenticated)
--       2) `public.consume_god_eye_access(p_room_id, p_user_id)` (service_role ONLY)
--       3) `public.refund_god_eye_access(p_room_id, p_user_id)` (service_role ONLY)
--       4) `public.get_my_recent_matches(p_limit default 10)` (authenticated)
--   - 4-street action telemetry capture (preserves ALL existing Step 3-10.3
--     badge, Ice Heart, shove-farming, Elo, forfeit & pg_cron logic untouched!)
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 함께 실행: `npx supabase functions deploy settle-hand`
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Profile Daily Free Quota Columns (separate from existing `god_eye_tickets`)
--    Existing Step 3-5 ticket column confirmed: `public.player_profiles.god_eye_tickets`
--    (integer NOT NULL DEFAULT 0 CHECK (0..10), daily 1st-place reward tracked via
--    `last_first_win_reward_date`).
-- ----------------------------------------------------------------------------

alter table public.player_profiles
  add column if not exists god_eye_daily_free_used integer not null default 0
    check (god_eye_daily_free_used >= 0),
  add column if not exists god_eye_daily_free_date date null;

-- Defense-in-depth: keep direct client writes to `player_profiles` strictly revoked
alter table public.player_profiles enable row level security;
revoke insert, update, delete on table public.player_profiles from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. New Tables & Indexes (Zero-Trust RLS — NO client policies!)
-- ----------------------------------------------------------------------------

-- [A] `public.match_hand_logs`: Per-hand structured telemetry for God's Eye scoring
create table if not exists public.match_hand_logs (
  id bigserial primary key,
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_no integer not null check (hand_no >= 1),
  is_bb_walk boolean not null default false,
  is_showdown boolean not null default false,
  has_human_participation boolean not null default false,
  pot_size bigint not null default 0 check (pot_size >= 0),
  small_blind integer not null default 0 check (small_blind >= 0),
  big_blind integer not null default 0 check (big_blind >= 0),
  board_cards jsonb not null default '[]'::jsonb,
  winners jsonb not null default '[]'::jsonb,
  ice_heart_snipe_seats jsonb not null default '[]'::jsonb,
  players_snapshot jsonb not null default '[]'::jsonb,
  actions_timeline jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  constraint match_hand_logs_room_hand_unique unique (room_id, hand_no)
);

create index if not exists idx_match_hand_logs_room_id
  on public.match_hand_logs (room_id);

create index if not exists idx_match_hand_logs_room_valid
  on public.match_hand_logs (room_id)
  where is_bb_walk = false;

create index if not exists idx_match_hand_logs_created_at
  on public.match_hand_logs (created_at);

-- [B] `public.match_god_eye_reports`: Shared per-room report cache (generated once per room)
create table if not exists public.match_god_eye_reports (
  room_id uuid primary key references public.rooms(id) on delete cascade,
  status text not null check (status in ('generating', 'ready', 'fallback')),
  facts_json jsonb not null default '{}'::jsonb,
  ai_json jsonb null,
  model_used text null,
  retry_count integer not null default 0 check (retry_count >= 0),
  started_at timestamptz null,
  completed_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- [C] `public.god_eye_unlocks`: Per-user report unlock ledger
create table if not exists public.god_eye_unlocks (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  source text not null check (source in ('daily_free', 'ticket')),
  unlocked_at timestamptz not null default now(),
  constraint god_eye_unlocks_room_user_unique unique (room_id, user_id)
);

create index if not exists idx_god_eye_unlocks_user_recent
  on public.god_eye_unlocks (user_id, unlocked_at desc);

-- [D] `public.hand_telemetry_events`: Ephemeral per-hand 4-street action buffer
--     Populated during play by DB triggers, serialized into `match_hand_logs`
--     by `settle-hand`, and pruned immediately after settlement (and by cron).
--     Kept strictly separate from `hand_action_events` so Step 3-5 badge logic
--     remains 100% untouched.
create table if not exists public.hand_telemetry_events (
  id bigserial primary key,
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null check (hand_number >= 1),
  street text not null check (street in ('preflop', 'flop', 'turn', 'river')),
  actor_player_id uuid not null,
  seat integer not null check (seat >= 0),
  action text not null check (action in ('fold', 'check', 'call', 'bet', 'raise', 'all_in')),
  amount integer not null default 0 check (amount >= 0),
  pot_before integer not null default 0 check (pot_before >= 0),
  pot_ratio_pct integer not null default 0 check (pot_ratio_pct >= 0),
  is_all_in boolean not null default false,
  is_forced boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_hand_telemetry_events_room_hand
  on public.hand_telemetry_events (room_id, hand_number, id);

create index if not exists idx_hand_telemetry_events_created_at
  on public.hand_telemetry_events (created_at);

-- Zero-Trust RLS Enforcement across ALL 4 tables (ZERO client policies!)
do $$
declare
  v_tbl text;
  v_pol record;
begin
  foreach v_tbl in array array[
    'match_hand_logs',
    'match_god_eye_reports',
    'god_eye_unlocks',
    'hand_telemetry_events'
  ]
  loop
    execute format('alter table public.%I enable row level security;', v_tbl);
    execute format('revoke all on table public.%I from public, anon, authenticated;', v_tbl);
    execute format('grant select, insert, update, delete on table public.%I to service_role;', v_tbl);

    for v_pol in
      select policyname
      from pg_policies
      where schemaname = 'public'
        and tablename = v_tbl
    loop
      execute format('drop policy if exists %I on public.%I;', v_pol.policyname, v_tbl);
    end loop;
  end loop;
end;
$$;

grant usage, select on sequence public.match_hand_logs_id_seq to service_role;
grant usage, select on sequence public.hand_telemetry_events_id_seq to service_role;

-- ----------------------------------------------------------------------------
-- 3. 14-Day Raw Log Retention (`cleanup_old_match_hand_logs`) & `pg_cron`
--    - Deletes ONLY raw `match_hand_logs` older than 14 days (plus orphan
--      ephemeral `hand_telemetry_events` older than 2 days).
--    - NEVER deletes `match_god_eye_reports` or `god_eye_unlocks`!
--    - Preserves `pocket_arena_weekly_top_100` & `pocket_arena_cleanup_stale_ranked_matches`!
-- ----------------------------------------------------------------------------

create or replace function public.cleanup_old_match_hand_logs()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted_logs integer := 0;
  v_deleted_events integer := 0;
begin
  delete from public.match_hand_logs
  where created_at < pg_catalog.now() - interval '14 days';
  get diagnostics v_deleted_logs = row_count;

  delete from public.hand_telemetry_events
  where created_at < pg_catalog.now() - interval '2 days';
  get diagnostics v_deleted_events = row_count;

  return jsonb_build_object(
    'deleted_match_hand_logs', v_deleted_logs,
    'deleted_hand_telemetry_events', v_deleted_events,
    'ran_at', pg_catalog.now()
  );
end;
$$;

revoke all on function public.cleanup_old_match_hand_logs() from public, anon, authenticated;
grant execute on function public.cleanup_old_match_hand_logs() to service_role;

-- Idempotent pg_cron registration: 03:00 KST daily = `0 18 * * *` UTC
do $$
declare
  v_job record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for v_job in
      select jobid
      from cron.job
      where jobname = 'pocket_arena_cleanup_old_match_hand_logs'
    loop
      perform cron.unschedule(v_job.jobid);
    end loop;

    perform cron.schedule(
      'pocket_arena_cleanup_old_match_hand_logs',
      '0 18 * * *',
      'select public.cleanup_old_match_hand_logs();'
    );
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. Room Lifecycle & 4-Street Action Telemetry Triggers
--    - Extends `private.handle_room_session_lifecycle()` so restarting a
--      friendly room clears stale `hand_telemetry_events`, `match_hand_logs`,
--      and `match_god_eye_reports` (preserving `god_eye_unlocks`).
--    - Extends `private.track_ranked_player_action()` to ALSO capture all
--      4 streets (`preflop`/`flop`/`turn`/`river`) & `check`/`fold`/`call`/
--      `bet`/`raise`/`all_in` into `public.hand_telemetry_events` while
--      leaving `room_match_stats` and `hand_action_events` 100% identical!
--    - Adds `private.track_street_closing_check()` on `public.rooms` to
--      capture human checks that immediately close a betting street.
-- ----------------------------------------------------------------------------

create or replace function private.handle_room_session_lifecycle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.game_mode <> 'online' then
    return new;
  end if;

  -- Starting or restarting a game: clear previous ephemeral stats, telemetry & session awards
  if old.status <> 'playing' and new.status = 'playing' then
    new.session_awards := null;
    delete from public.room_match_stats where room_id = new.id;
    delete from public.hand_action_events where room_id = new.id;
    delete from public.hand_telemetry_events where room_id = new.id;
    delete from public.match_hand_logs where room_id = new.id;
    delete from public.match_god_eye_reports where room_id = new.id;
    return new;
  end if;

  -- Friendly online room finishing (any finish path): compute ephemeral session_awards once
  if old.status = 'playing'
    and new.status = 'finished'
    and new.is_ranked = false
    and new.session_awards is null then
    new.session_awards := public.finalize_friendly_session_awards(new.id);
  end if;

  return new;
end;
$$;

revoke all on function private.handle_room_session_lifecycle() from public, anon, authenticated;

create or replace function private.track_ranked_player_action()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms%rowtype;
  v_added integer := 0;
  v_aggressor_id uuid := null;
  v_is_forced boolean := false;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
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
$$;

revoke all on function private.track_ranked_player_action() from public, anon, authenticated;

-- Re-attach trigger to also fire when `has_acted` flips false -> true (checks)
drop trigger if exists trg_track_ranked_player_action on public.players;
create trigger trg_track_ranked_player_action
  after update of is_folded, total_hand_bet, has_acted
  on public.players
  for each row
  when (
    (old.is_folded = false and new.is_folded = true)
    or (new.total_hand_bet > old.total_hand_bet)
    or (old.has_acted = false and new.has_acted = true)
  )
  execute function private.track_ranked_player_action();

-- Capture street-closing human checks (where `advanceStreet` resets `has_acted = false` before DB write)
create or replace function private.track_street_closing_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid;
  v_last_seat integer;
  v_last_action text;
begin
  if old.game_mode <> 'online'
    or old.status <> 'playing'
    or new.status <> 'playing'
    or old.hand_number < 1
    or old.hand_number <> new.hand_number
    or old.street not in ('preflop', 'flop', 'turn', 'river')
    or new.street is not distinct from old.street
    or old.current_turn_seat is null
    or coalesce(new.pot, 0) <> coalesce(old.pot, 0)
    or coalesce(new.last_action_text, '') not like '% 체크%' then
    return null;
  end if;

  select p.id
  into v_actor_id
  from public.players p
  where p.room_id = old.id
    and p.seat_index = old.current_turn_seat
    and p.is_eliminated = false
    and p.is_folded = false
  limit 1;

  if not found or v_actor_id is null then
    return null;
  end if;

  -- Skip if the players trigger already logged this exact check (e.g. bot check)
  select e.seat, e.action
  into v_last_seat, v_last_action
  from public.hand_telemetry_events e
  where e.room_id = old.id
    and e.hand_number = old.hand_number
    and e.street = old.street
  order by e.id desc
  limit 1;

  if v_last_seat = old.current_turn_seat and v_last_action = 'check' then
    return null;
  end if;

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
    old.id,
    old.hand_number,
    old.street,
    v_actor_id,
    old.current_turn_seat,
    'check',
    0,
    greatest(0, coalesce(old.pot, 0)),
    0,
    false,
    false
  );

  return null;
end;
$$;

revoke all on function private.track_street_closing_check() from public, anon, authenticated;

drop trigger if exists trg_track_street_closing_check on public.rooms;
create trigger trg_track_street_closing_check
  after update of street
  on public.rooms
  for each row
  when (old.street is distinct from new.street)
  execute function private.track_street_closing_check();

-- ----------------------------------------------------------------------------
-- 5. Server RPC 1: `public.get_my_god_eye_quota()` (authenticated)
--    - Computes daily free usage (0..2) against KST date (`Asia/Seoul`)
--    - Reads stored ranked 1st-place tickets from `player_profiles.god_eye_tickets`
--    - Returns next KST midnight (`00:00 KST`) as ISO 8601 UTC timestamp
-- ----------------------------------------------------------------------------

create or replace function public.get_my_god_eye_quota()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_kst_today date := (pg_catalog.now() at time zone 'Asia/Seoul')::date;
  v_next_reset_at timestamptz := (((pg_catalog.now() at time zone 'Asia/Seoul')::date + 1)::timestamp at time zone 'Asia/Seoul');
  v_next_reset_iso text := to_char(v_next_reset_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_profile public.player_profiles%rowtype;
  v_used integer := 0;
  v_remaining integer := 2;
  v_tickets integer := 0;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select *
  into v_profile
  from public.player_profiles
  where user_id = v_uid;

  if found then
    if v_profile.god_eye_daily_free_date = v_kst_today then
      v_used := least(2, greatest(0, coalesce(v_profile.god_eye_daily_free_used, 0)));
    else
      v_used := 0;
    end if;
    v_remaining := greatest(0, 2 - v_used);
    v_tickets := greatest(0, coalesce(v_profile.god_eye_tickets, 0));
  end if;

  return jsonb_build_object(
    'daily_free_limit', 2,
    'daily_free_used', v_used,
    'daily_free_remaining', v_remaining,
    'stored_tickets', v_tickets,
    'next_reset_at', v_next_reset_iso
  );
end;
$$;

revoke all on function public.get_my_god_eye_quota() from public, anon;
grant execute on function public.get_my_god_eye_quota() to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 6. Server RPC 2: `public.consume_god_eye_access(p_room_id, p_user_id)`
--    - Strictly `service_role` ONLY (clients can NEVER invoke directly!)
--    - Strict execution order:
--        1) Eligibility (finished online ranked/friendly room + human participant)
--        2) Priority 0: Already unlocked -> free re-view (`charged: false`)
--        3) Minimum valid hands guard (`match_hand_logs` non-BB-walk >= 3)
--        4) `SELECT ... FOR UPDATE` lock on `player_profiles` + re-check unlock
--        5) Priority 1: Daily free quota (2/day, KST reset) consumed FIRST
--        6) Priority 2: Stored `god_eye_tickets` (-1) consumed ONLY after free 2 used
--        7) Exhausted -> `{ ok: false, error: 'QUOTA_EXHAUSTED', ... }`
-- ----------------------------------------------------------------------------

create or replace function public.consume_god_eye_access(
  p_room_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce(auth.jwt() ->> 'role', current_setting('request.jwt.claim.role', true), '');
  v_kst_today date := (pg_catalog.now() at time zone 'Asia/Seoul')::date;
  v_next_reset_at timestamptz := (((pg_catalog.now() at time zone 'Asia/Seoul')::date + 1)::timestamp at time zone 'Asia/Seoul');
  v_next_reset_iso text := to_char(v_next_reset_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_room public.rooms%rowtype;
  v_existing_source text;
  v_valid_hand_count integer := 0;
  v_profile public.player_profiles%rowtype;
  v_used integer := 0;
  v_next_used integer := 0;
  v_cur_tickets integer := 0;
  v_next_tickets integer := 0;
begin
  if v_jwt_role <> 'service_role' then
    raise exception 'SERVICE_ROLE_ONLY';
  end if;

  if p_room_id is null or p_user_id is null then
    return jsonb_build_object(
      'ok', false,
      'error', 'INVALID_ARGUMENTS'
    );
  end if;

  -- 1) Pre-flight eligibility verification (ZERO deduction on failure)
  select *
  into v_room
  from public.rooms
  where id = p_room_id;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'error', 'ROOM_NOT_FOUND'
    );
  end if;

  -- Strictly official ranked (`is_ranked = true`) or friendly online (`is_ranked = false`) ONLY
  if v_room.game_mode <> 'online' then
    return jsonb_build_object(
      'ok', false,
      'error', 'UNSUPPORTED_GAME_MODE'
    );
  end if;

  if v_room.status <> 'finished' then
    return jsonb_build_object(
      'ok', false,
      'error', 'ROOM_NOT_FINISHED'
    );
  end if;

  if not exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = p_user_id
      and p.is_bot = false
  ) then
    return jsonb_build_object(
      'ok', false,
      'error', 'NOT_PARTICIPANT'
    );
  end if;

  -- 2) Priority 0: Already unlocked -> free re-view immediately
  select u.source
  into v_existing_source
  from public.god_eye_unlocks u
  where u.room_id = p_room_id
    and u.user_id = p_user_id;

  if found then
    return jsonb_build_object(
      'ok', true,
      'status', 'already_unlocked',
      'charged', false,
      'source', v_existing_source
    );
  end if;

  -- 3) Minimum valid hands guard (at least 3 non-BB-walk hands logged)
  select count(*)::integer
  into v_valid_hand_count
  from public.match_hand_logs l
  where l.room_id = p_room_id
    and l.is_bb_walk = false;

  if v_valid_hand_count < 3 then
    return jsonb_build_object(
      'ok', false,
      'error', 'INSUFFICIENT_HANDS',
      'valid_hand_count', v_valid_hand_count
    );
  end if;

  -- 4) Concurrency lock on user profile row (`FOR UPDATE`) + double-check unlock
  select *
  into v_profile
  from public.player_profiles
  where user_id = p_user_id
  for update;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'error', 'PROFILE_NOT_FOUND'
    );
  end if;

  select u.source
  into v_existing_source
  from public.god_eye_unlocks u
  where u.room_id = p_room_id
    and u.user_id = p_user_id;

  if found then
    return jsonb_build_object(
      'ok', true,
      'status', 'already_unlocked',
      'charged', false,
      'source', v_existing_source
    );
  end if;

  -- 5) Priority 1: Daily Free 2 uses FIRST (KST date rollover)
  if v_profile.god_eye_daily_free_date = v_kst_today then
    v_used := greatest(0, coalesce(v_profile.god_eye_daily_free_used, 0));
  else
    v_used := 0;
  end if;
  v_cur_tickets := greatest(0, coalesce(v_profile.god_eye_tickets, 0));

  if v_used < 2 then
    v_next_used := v_used + 1;

    update public.player_profiles
    set
      god_eye_daily_free_used = v_next_used,
      god_eye_daily_free_date = v_kst_today,
      updated_at = pg_catalog.now()
    where user_id = p_user_id;

    insert into public.god_eye_unlocks (room_id, user_id, source)
    values (p_room_id, p_user_id, 'daily_free');

    return jsonb_build_object(
      'ok', true,
      'status', 'unlocked',
      'charged', true,
      'source', 'daily_free',
      'daily_free_limit', 2,
      'daily_free_used', v_next_used,
      'daily_free_remaining', greatest(0, 2 - v_next_used),
      'stored_tickets', v_cur_tickets,
      'next_reset_at', v_next_reset_iso
    );
  end if;

  -- 6) Priority 2: Stored ranked 1st-place ticket (-1) ONLY after daily free 2 exhausted
  if v_cur_tickets >= 1 then
    v_next_tickets := v_cur_tickets - 1;

    update public.player_profiles
    set
      god_eye_tickets = v_next_tickets,
      updated_at = pg_catalog.now()
    where user_id = p_user_id;

    insert into public.god_eye_unlocks (room_id, user_id, source)
    values (p_room_id, p_user_id, 'ticket');

    return jsonb_build_object(
      'ok', true,
      'status', 'unlocked',
      'charged', true,
      'source', 'ticket',
      'daily_free_limit', 2,
      'daily_free_used', least(2, v_used),
      'daily_free_remaining', 0,
      'stored_tickets', v_next_tickets,
      'next_reset_at', v_next_reset_iso
    );
  end if;

  -- 7) Both daily free & stored tickets exhausted
  return jsonb_build_object(
    'ok', false,
    'error', 'QUOTA_EXHAUSTED',
    'daily_free_limit', 2,
    'daily_free_used', least(2, v_used),
    'daily_free_remaining', 0,
    'stored_tickets', 0,
    'next_reset_at', v_next_reset_iso
  );
end;
$$;

revoke all on function public.consume_god_eye_access(uuid, uuid) from public, anon, authenticated;
grant execute on function public.consume_god_eye_access(uuid, uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 7. Server RPC 3: `public.refund_god_eye_access(p_room_id, p_user_id)`
--    - Strictly `service_role` ONLY (atomic & idempotent refund on failure)
--    - Acquires `FOR UPDATE` on `player_profiles`, deletes unlock row via
--      `DELETE ... RETURNING source, unlocked_at`, and restores either
--      `god_eye_tickets + 1` or today's `god_eye_daily_free_used - 1`.
-- ----------------------------------------------------------------------------

create or replace function public.refund_god_eye_access(
  p_room_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce(auth.jwt() ->> 'role', current_setting('request.jwt.claim.role', true), '');
  v_kst_today date := (pg_catalog.now() at time zone 'Asia/Seoul')::date;
  v_profile public.player_profiles%rowtype;
  v_deleted_source text;
  v_deleted_unlocked_at timestamptz;
  v_unlocked_kst_date date;
  v_next_used integer;
  v_next_tickets integer;
begin
  if v_jwt_role <> 'service_role' then
    raise exception 'SERVICE_ROLE_ONLY';
  end if;

  if p_room_id is null or p_user_id is null then
    return jsonb_build_object(
      'ok', false,
      'error', 'INVALID_ARGUMENTS'
    );
  end if;

  -- Lock profile row first (matches lock order of `consume_god_eye_access`)
  select *
  into v_profile
  from public.player_profiles
  where user_id = p_user_id
  for update;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'error', 'PROFILE_NOT_FOUND'
    );
  end if;

  delete from public.god_eye_unlocks
  where room_id = p_room_id
    and user_id = p_user_id
  returning source, unlocked_at
  into v_deleted_source, v_deleted_unlocked_at;

  if not found then
    return jsonb_build_object(
      'ok', true,
      'refunded', false,
      'reason', 'NO_UNLOCK_TO_REFUND'
    );
  end if;

  v_next_used := case
    when v_profile.god_eye_daily_free_date = v_kst_today
      then greatest(0, coalesce(v_profile.god_eye_daily_free_used, 0))
    else 0
  end;
  v_next_tickets := greatest(0, coalesce(v_profile.god_eye_tickets, 0));

  if v_deleted_source = 'ticket' then
    v_next_tickets := least(10, v_next_tickets + 1);

    update public.player_profiles
    set
      god_eye_tickets = v_next_tickets,
      updated_at = pg_catalog.now()
    where user_id = p_user_id;

  elsif v_deleted_source = 'daily_free' then
    v_unlocked_kst_date := (v_deleted_unlocked_at at time zone 'Asia/Seoul')::date;

    if v_unlocked_kst_date = v_kst_today and v_profile.god_eye_daily_free_date = v_kst_today then
      v_next_used := greatest(0, v_next_used - 1);

      update public.player_profiles
      set
        god_eye_daily_free_used = v_next_used,
        updated_at = pg_catalog.now()
      where user_id = p_user_id;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'refunded', true,
    'source', v_deleted_source,
    'daily_free_used', v_next_used,
    'daily_free_remaining', greatest(0, 2 - v_next_used),
    'stored_tickets', v_next_tickets
  );
end;
$$;

revoke all on function public.refund_god_eye_access(uuid, uuid) from public, anon, authenticated;
grant execute on function public.refund_god_eye_access(uuid, uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 8. Server RPC 4: `public.get_my_recent_matches(p_limit default 10)` (authenticated)
--    - Clamps `p_limit` to `1..10`
--    - Returns caller's latest finished official ranked & friendly online matches
--    - NEVER exposes hole cards, raw hand logs, facts_json, or ai_json!
--    - `can_open_god_eye`:
--        `(is_unlocked AND report_status IS NOT NULL) OR (valid_hand_count >= 3)`
-- ----------------------------------------------------------------------------

create or replace function public.get_my_recent_matches(
  p_limit integer default 10
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_limit integer := least(10, greatest(1, coalesce(p_limit, 10)));
  v_result jsonb := '[]'::jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  with my_finished_rooms as (
    select
      r.id as room_id,
      case when r.is_ranked then 'ranked' else 'friendly' end as match_type,
      coalesce(r.lp_settled_at, r.updated_at, r.created_at) as finished_at,
      p.finish_rank as my_final_rank,
      case when r.is_ranked then p.lp_delta else null end as my_lp_delta
    from public.players p
    join public.rooms r on r.id = p.room_id
    where p.user_id = v_uid
      and p.is_bot = false
      and r.game_mode = 'online'
      and r.status = 'finished'
    order by coalesce(r.lp_settled_at, r.updated_at, r.created_at) desc, r.id desc
    limit v_limit
  ),
  enriched as (
    select
      m.room_id,
      m.match_type,
      m.finished_at,
      m.my_final_rank,
      (
        select count(*)::integer
        from public.players p_all
        where p_all.room_id = m.room_id
      ) as total_players,
      m.my_lp_delta,
      (
        select count(*)::integer
        from public.match_hand_logs l
        where l.room_id = m.room_id
          and l.is_bb_walk = false
      ) as valid_hand_count,
      exists (
        select 1
        from public.god_eye_unlocks u
        where u.room_id = m.room_id
          and u.user_id = v_uid
      ) as is_unlocked,
      rep.status as report_status
    from my_finished_rooms m
    left join public.match_god_eye_reports rep on rep.room_id = m.room_id
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'room_id', e.room_id,
        'match_type', e.match_type,
        'finished_at', e.finished_at,
        'my_final_rank', e.my_final_rank,
        'total_players', e.total_players,
        'my_lp_delta', e.my_lp_delta,
        'valid_hand_count', e.valid_hand_count,
        'is_unlocked', e.is_unlocked,
        'report_status', e.report_status,
        'can_open_god_eye', (
          (e.is_unlocked and e.report_status is not null)
          or e.valid_hand_count >= 3
        )
      )
      order by e.finished_at desc, e.room_id desc
    ),
    '[]'::jsonb
  )
  into v_result
  from enriched e;

  return v_result;
end;
$$;

revoke all on function public.get_my_recent_matches(integer) from public, anon;
grant execute on function public.get_my_recent_matches(integer) to authenticated, service_role;
