-- ============================================================================
-- Step 3-5 FINAL: Official Top 100 Leaderboard, Zero-Trust 18 Official Badges
--                 (with Cumulative Count Sync & Sealed room_match_stats),
--                 Weekly Top 100 Settlement & Daily 1st-Place AI God-Eye Ticket
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- Zero-Trust 원칙:
--   1. 공식 랭크전(is_ranked = true AND game_mode = 'online') 전용.
--      친선전(is_ranked = false), AI 봇, 오프라인 칩보드에는 일절 영향 없음.
--   2. 매치 진행 중 모든 핸드 통계/비공개 패 판정(블러핑 장인·히어로 폴드 등)은
--      클라이언트가 절대 SELECT/쓰기할 수 없는 서버 전용 테이블
--      `public.room_match_stats` 및 `public.hand_action_events`에만 임시 누적하고,
--      매치가 최종 종료될 때 `user_badge_progress` & `user_badges.metadata.count`로 일괄 반영.
--   3. `user_badges` / `user_badge_progress` / `player_profiles` 클라이언트 직접 쓰기 전면 차단.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions: player_profiles, players, rooms
-- ----------------------------------------------------------------------------

-- 1A. public.player_profiles
alter table public.player_profiles
  add column if not exists equipped_badge_id text null;

alter table public.player_profiles
  add column if not exists current_win_streak integer not null default 0
  check (current_win_streak >= 0);

alter table public.player_profiles
  add column if not exists best_win_streak integer not null default 0
  check (best_win_streak >= 0);

alter table public.player_profiles
  add column if not exists god_eye_tickets integer not null default 0
  check (god_eye_tickets between 0 and 10);

alter table public.player_profiles
  add column if not exists last_first_win_reward_date date null;

-- Keep best_win_streak consistent if current_win_streak already had data
update public.player_profiles
set best_win_streak = greatest(best_win_streak, current_win_streak)
where best_win_streak < current_win_streak;

create index if not exists idx_player_profiles_leaderboard
  on public.player_profiles (lp desc, first_place_count desc, games_played desc, created_at asc)
  where games_played >= 10;

-- 1B. public.players: drop any draft match_stats column (must NEVER live on Realtime players table!)
--     Keep ONLY post-match final result snapshots written at status = 'finished'
alter table public.players
  drop column if exists match_stats;

alter table public.players
  add column if not exists newly_unlocked_badges text[] not null default '{}'::text[];

alter table public.players
  add column if not exists earned_god_eye_ticket boolean not null default false;

alter table public.players
  add column if not exists god_eye_ticket_capped boolean not null default false;

-- 1C. public.rooms: track pre-river all-in runout for accurate 'river_miracle' & 'official_badbeat'
alter table public.rooms
  add column if not exists all_in_before_river boolean not null default false;

-- Clean up superseded 16-badge draft function if it was previously created
drop function if exists public.apply_ranked_hand_badges(uuid, jsonb);

-- ----------------------------------------------------------------------------
-- 2. Sealed Server-Only Match Tracking Tables (ZERO client SELECT/write access!)
--    Prevents F12/Realtime reverse-engineering of opponents' folded private hands
-- ----------------------------------------------------------------------------

-- 2A. public.room_match_stats: temporary per-match stats & deferred hand badge counters
create table if not exists public.room_match_stats (
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references public.player_profiles(user_id) on delete cascade,
  stats jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

alter table public.room_match_stats enable row level security;

revoke all on table public.room_match_stats from public, anon, authenticated;
grant select, insert, update, delete on table public.room_match_stats to service_role;

-- Drop ANY policies on room_match_stats so NO client can ever SELECT/INSERT/UPDATE/DELETE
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
end $$;

-- 2B. public.hand_action_events: temporary Turn/River action log for bluff_master / hero_call / hero_fold
create table if not exists public.hand_action_events (
  id bigint generated always as identity primary key,
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null,
  street text not null check (street in ('turn', 'river')),
  actor_player_id uuid not null,
  action_type text not null check (action_type in ('bet_or_raise', 'call', 'fold')),
  amount integer not null default 0 check (amount >= 0),
  pot_before integer not null default 0 check (pot_before >= 0),
  facing_aggressor_player_id uuid null,
  is_forced boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_hand_action_events_room_hand
  on public.hand_action_events (room_id, hand_number, id);

alter table public.hand_action_events enable row level security;

revoke all on table public.hand_action_events from public, anon, authenticated;
grant select, insert, update, delete on table public.hand_action_events to service_role;

-- Drop ANY policies on hand_action_events so NO client can ever access it
do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'hand_action_events'
  loop
    execute format('drop policy if exists %I on public.hand_action_events;', v_pol.policyname);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Badge Tables & Zero-Trust RLS: public.user_badges, public.user_badge_progress
-- ----------------------------------------------------------------------------

create table if not exists public.user_badges (
  user_id uuid not null references public.player_profiles(user_id) on delete cascade,
  badge_id text not null,
  unlocked_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  primary key (user_id, badge_id)
);

create index if not exists idx_user_badges_badge_id
  on public.user_badges(badge_id);

alter table public.user_badges enable row level security;

-- Public SELECT for authenticated users (table seats, leaderboard, popover);
-- Direct INSERT / UPDATE / DELETE completely blocked for clients!
revoke all on table public.user_badges from public, anon, authenticated;
grant select on table public.user_badges to authenticated;
grant select, insert, update, delete on table public.user_badges to service_role;

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'user_badges'
  loop
    execute format('drop policy if exists %I on public.user_badges;', v_pol.policyname);
  end loop;
end $$;

create policy "Authenticated users can view unlocked badges"
  on public.user_badges
  for select
  to authenticated
  using (true);

create table if not exists public.user_badge_progress (
  user_id uuid not null references public.player_profiles(user_id) on delete cascade,
  badge_id text not null,
  current_value integer not null default 0 check (current_value >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, badge_id)
);

alter table public.user_badge_progress enable row level security;

-- Strictly own-row SELECT only; direct writes completely blocked for clients!
revoke all on table public.user_badge_progress from public, anon, authenticated;
grant select on table public.user_badge_progress to authenticated;
grant select, insert, update, delete on table public.user_badge_progress to service_role;

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'user_badge_progress'
  loop
    execute format('drop policy if exists %I on public.user_badge_progress;', v_pol.policyname);
  end loop;
end $$;

create policy "Users can view own badge progress only"
  on public.user_badge_progress
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Re-verify public.player_profiles client direct writes stay 100% blocked
alter table public.player_profiles enable row level security;
revoke all on table public.player_profiles from public, anon, authenticated;
grant select on table public.player_profiles to authenticated;
grant select, insert, update, delete on table public.player_profiles to service_role;

-- ----------------------------------------------------------------------------
-- 4. Safe Badge Equip RPC: public.equip_badge(p_badge_id text)
-- ----------------------------------------------------------------------------

create or replace function public.equip_badge(
  p_badge_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_clean_badge text := nullif(btrim(coalesce(p_badge_id, '')), '');
  v_badge public.user_badges%rowtype;
  v_expires_at timestamptz;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if not exists (
    select 1 from public.player_profiles where user_id = v_uid
  ) then
    raise exception 'PROFILE_NOT_FOUND';
  end if;

  -- Unequip when NULL/empty
  if v_clean_badge is null then
    update public.player_profiles
    set
      equipped_badge_id = null,
      updated_at = now()
    where user_id = v_uid;

    return jsonb_build_object(
      'ok', true,
      'equipped_badge_id', null
    );
  end if;

  -- Verify user actually owns this badge
  select * into v_badge
  from public.user_badges
  where user_id = v_uid
    and badge_id = v_clean_badge;

  if not found then
    raise exception 'BADGE_NOT_OWNED';
  end if;

  -- Weekly Top 100 badge requires active = true AND expires_at > now()
  if v_clean_badge = 'weekly_top_100' then
    if coalesce((v_badge.metadata->>'active')::boolean, false) <> true then
      raise exception 'WEEKLY_BADGE_EXPIRED';
    end if;

    begin
      v_expires_at := (v_badge.metadata->>'expires_at')::timestamptz;
    exception when others then
      v_expires_at := null;
    end;

    if v_expires_at is null or v_expires_at <= now() then
      update public.user_badges
      set metadata = jsonb_set(metadata, '{active}', 'false'::jsonb, true)
      where user_id = v_uid
        and badge_id = 'weekly_top_100';

      update public.player_profiles
      set
        equipped_badge_id = null,
        updated_at = now()
      where user_id = v_uid
        and equipped_badge_id = 'weekly_top_100';

      raise exception 'WEEKLY_BADGE_EXPIRED';
    end if;
  end if;

  update public.player_profiles
  set
    equipped_badge_id = v_clean_badge,
    updated_at = now()
  where user_id = v_uid;

  return jsonb_build_object(
    'ok', true,
    'equipped_badge_id', v_clean_badge
  );
end;
$$;

revoke all on function public.equip_badge(text) from public, anon;
grant execute on function public.equip_badge(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Internal Zero-Trust Badge Flush & Count Sync Helpers (NEVER client-callable)
--    - Continues accumulating user_badge_progress even AFTER unlocking
--    - Syncs user_badges.metadata.count on every match finish while preserving unlocked_at
-- ----------------------------------------------------------------------------

drop function if exists private.unlock_user_badge(uuid, text, jsonb);
drop function if exists private.increment_badge_progress(uuid, text, integer, integer);
drop function if exists private.set_badge_progress(uuid, text, integer, integer, boolean);

create or replace function private.apply_cumulative_badge(
  p_user_id uuid,
  p_badge_id text,
  p_delta integer,
  p_target integer,
  p_store_count boolean default true
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_new_val integer;
  v_already_owned boolean;
begin
  if p_user_id is null or p_badge_id is null or coalesce(p_delta, 0) <= 0 then
    return false;
  end if;

  insert into public.user_badge_progress (user_id, badge_id, current_value, updated_at)
  values (p_user_id, p_badge_id, p_delta, pg_catalog.now())
  on conflict (user_id, badge_id) do update
    set
      current_value = public.user_badge_progress.current_value + excluded.current_value,
      updated_at = pg_catalog.now()
  returning current_value into v_new_val;

  if v_new_val < p_target then
    return false;
  end if;

  select exists (
    select 1
    from public.user_badges
    where user_id = p_user_id
      and badge_id = p_badge_id
  ) into v_already_owned;

  if not v_already_owned then
    insert into public.user_badges (user_id, badge_id, unlocked_at, metadata)
    values (
      p_user_id,
      p_badge_id,
      pg_catalog.now(),
      case
        when p_store_count then jsonb_build_object('count', v_new_val)
        else '{}'::jsonb
      end
    )
    on conflict (user_id, badge_id) do update
      set metadata = case
        when p_store_count then jsonb_set(coalesce(public.user_badges.metadata, '{}'::jsonb), '{count}', to_jsonb(v_new_val), true)
        else public.user_badges.metadata
      end;
    return true;
  elsif p_store_count then
    update public.user_badges
    set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{count}', to_jsonb(v_new_val), true)
    where user_id = p_user_id
      and badge_id = p_badge_id;
  end if;

  return false;
end;
$$;

create or replace function private.sync_absolute_badge(
  p_user_id uuid,
  p_badge_id text,
  p_progress_value integer,
  p_count_value integer,
  p_target integer,
  p_store_count boolean default true
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_safe_progress integer := greatest(0, coalesce(p_progress_value, 0));
  v_safe_count integer := greatest(0, coalesce(p_count_value, 0));
  v_already_owned boolean;
begin
  if p_user_id is null or p_badge_id is null then
    return false;
  end if;

  insert into public.user_badge_progress (user_id, badge_id, current_value, updated_at)
  values (p_user_id, p_badge_id, v_safe_progress, pg_catalog.now())
  on conflict (user_id, badge_id) do update
    set
      current_value = excluded.current_value,
      updated_at = pg_catalog.now();

  if greatest(v_safe_progress, v_safe_count) < p_target then
    return false;
  end if;

  select exists (
    select 1
    from public.user_badges
    where user_id = p_user_id
      and badge_id = p_badge_id
  ) into v_already_owned;

  if not v_already_owned then
    insert into public.user_badges (user_id, badge_id, unlocked_at, metadata)
    values (
      p_user_id,
      p_badge_id,
      pg_catalog.now(),
      case
        when p_store_count then jsonb_build_object('count', v_safe_count)
        else '{}'::jsonb
      end
    )
    on conflict (user_id, badge_id) do update
      set metadata = case
        when p_store_count then jsonb_set(coalesce(public.user_badges.metadata, '{}'::jsonb), '{count}', to_jsonb(v_safe_count), true)
        else public.user_badges.metadata
      end;
    return true;
  elsif p_store_count then
    update public.user_badges
    set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{count}', to_jsonb(v_safe_count), true)
    where user_id = p_user_id
      and badge_id = p_badge_id;
  end if;

  return false;
end;
$$;

revoke all on function private.apply_cumulative_badge(uuid, text, integer, integer, boolean)
  from public, anon, authenticated;
revoke all on function private.sync_absolute_badge(uuid, text, integer, integer, integer, boolean)
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Real-Time Official Top 100 Leaderboard RPC: public.get_ranked_leaderboard()
--    - Real human profiles ONLY (AI bots never exist in player_profiles)
--    - Qualified: games_played >= 10
--    - Includes equipped_badge_metadata (with cumulative count & weekly labels)
-- ----------------------------------------------------------------------------

create or replace function public.get_ranked_leaderboard(
  p_limit integer default 100
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 100), 1), 100);
  v_entries jsonb;
  v_my_entry jsonb := null;
  v_my_profile public.player_profiles%rowtype;
  v_my_badge_meta jsonb := null;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  with ranked as (
    select
      row_number() over (
        order by
          pp.lp desc,
          pp.first_place_count desc,
          pp.games_played desc,
          pp.created_at asc
      )::integer as rank,
      pp.user_id,
      pp.nickname,
      pp.lp,
      pp.games_played as ranked_games_played,
      pp.first_place_count as ranked_wins,
      pp.top3_count,
      case
        when pp.equipped_badge_id = 'weekly_top_100'
          and (
            ub.badge_id is null
            or coalesce((ub.metadata->>'active')::boolean, false) <> true
            or (ub.metadata->>'expires_at')::timestamptz <= now()
          )
        then null
        else pp.equipped_badge_id
      end as equipped_badge_id,
      case
        when pp.equipped_badge_id = 'weekly_top_100'
          and (
            ub.badge_id is null
            or coalesce((ub.metadata->>'active')::boolean, false) <> true
            or (ub.metadata->>'expires_at')::timestamptz <= now()
          )
        then null
        else ub.metadata
      end as equipped_badge_metadata,
      ub.unlocked_at as equipped_badge_unlocked_at
    from public.player_profiles pp
    left join public.user_badges ub
      on ub.user_id = pp.user_id
     and ub.badge_id = pp.equipped_badge_id
    where pp.games_played >= 10
  )
  select
    coalesce(
      (
        select jsonb_agg(to_jsonb(r) order by r.rank asc)
        from (select * from ranked order by rank asc limit v_limit) r
      ),
      '[]'::jsonb
    ),
    (
      select to_jsonb(r)
      from ranked r
      where r.user_id = v_uid
      limit 1
    )
  into v_entries, v_my_entry;

  if v_my_entry is null then
    select * into v_my_profile
    from public.player_profiles
    where user_id = v_uid;

    if found then
      if v_my_profile.equipped_badge_id is not null then
        select metadata into v_my_badge_meta
        from public.user_badges
        where user_id = v_uid
          and badge_id = v_my_profile.equipped_badge_id;
      end if;

      v_my_entry := jsonb_build_object(
        'rank', null,
        'user_id', v_my_profile.user_id,
        'nickname', v_my_profile.nickname,
        'lp', v_my_profile.lp,
        'ranked_games_played', v_my_profile.games_played,
        'ranked_wins', v_my_profile.first_place_count,
        'top3_count', v_my_profile.top3_count,
        'equipped_badge_id', v_my_profile.equipped_badge_id,
        'equipped_badge_metadata', v_my_badge_meta
      );
    end if;
  end if;

  return jsonb_build_object(
    'entries', v_entries,
    'my_entry', v_my_entry,
    'server_now', now()
  );
end;
$$;

revoke all on function public.get_ranked_leaderboard(integer) from public, anon;
grant execute on function public.get_ranked_leaderboard(integer) to authenticated;

-- ----------------------------------------------------------------------------
-- 7. Weekly Top 100 Settlement Function: public.settle_weekly_top_100()
--    - Runs every Monday 00:00 KST (= Sunday 15:00 UTC, cron '0 15 * * 0')
--    - Qualified: real human profiles with games_played >= 10 AND lp >= 1100
--    - Korean standard Thursday-based week label ('YYYY년 M월 W주차' / 'M월 W주')
--    - Permanent Hall-of-Fame preservation (best_rank, best_week_label, total_weeks)
--    - Auto-deactivates & auto-unequips non-qualifiers
-- ----------------------------------------------------------------------------

create or replace function public.settle_weekly_top_100()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_kst_now timestamp := now() at time zone 'Asia/Seoul';
  v_monday date := date_trunc('week', v_kst_now)::date;
  v_prev_thursday date := v_monday - 4; -- Thursday of the completed Mon..Sun week
  v_year integer := extract(year from v_prev_thursday)::integer;
  v_month integer := extract(month from v_prev_thursday)::integer;
  v_week_num integer := ((extract(day from v_prev_thursday)::integer - 1) / 7) + 1;
  v_week_label_full text := v_year::text || '년 ' || v_month::text || '월 ' || v_week_num::text || '주차';
  v_week_label_short text := v_month::text || '월 ' || v_week_num::text || '주';
  v_expires_at timestamptz := ((v_monday + 7)::timestamp at time zone 'Asia/Seoul');
  v_expires_iso text := to_char(v_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_winner record;
  v_winner_uids uuid[] := '{}'::uuid[];
  v_existing_meta jsonb;
  v_prev_best_rank integer;
  v_prev_best_week text;
  v_prev_total_weeks integer;
  v_prev_week_full text;
  v_new_best_rank integer;
  v_new_best_week text;
  v_new_total_weeks integer;
  v_awarded_count integer := 0;
  v_expired_count integer := 0;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pocket_arena_weekly_top_100'));

  for v_winner in
    select
      pp.user_id,
      row_number() over (
        order by
          pp.lp desc,
          pp.first_place_count desc,
          pp.games_played desc,
          pp.created_at asc
      )::integer as rank
    from public.player_profiles pp
    where pp.games_played >= 10
      and pp.lp >= 1100
    order by rank asc
    limit 100
  loop
    v_winner_uids := array_append(v_winner_uids, v_winner.user_id);

    select metadata
    into v_existing_meta
    from public.user_badges
    where user_id = v_winner.user_id
      and badge_id = 'weekly_top_100'
    for update;

    v_prev_best_rank := nullif(v_existing_meta->>'best_rank', '')::integer;
    v_prev_best_week := nullif(v_existing_meta->>'best_week_label', '');
    v_prev_total_weeks := coalesce(nullif(v_existing_meta->>'total_weeks', '')::integer, 0);
    v_prev_week_full := nullif(v_existing_meta->>'week_label_full', '');

    v_new_best_rank := least(coalesce(v_prev_best_rank, v_winner.rank), v_winner.rank);
    v_new_best_week := case
      when v_prev_best_rank is null or v_winner.rank <= v_prev_best_rank then v_week_label_full
      else coalesce(v_prev_best_week, v_week_label_full)
    end;
    v_new_total_weeks := case
      when v_prev_week_full = v_week_label_full then greatest(v_prev_total_weeks, 1)
      else v_prev_total_weeks + 1
    end;

    insert into public.user_badges (user_id, badge_id, unlocked_at, metadata)
    values (
      v_winner.user_id,
      'weekly_top_100',
      now(),
      jsonb_build_object(
        'active', true,
        'week_label_short', v_week_label_short,
        'week_label_full', v_week_label_full,
        'rank', v_winner.rank,
        'expires_at', v_expires_iso,
        'best_rank', v_new_best_rank,
        'best_week_label', v_new_best_week,
        'total_weeks', v_new_total_weeks
      )
    )
    on conflict (user_id, badge_id) do update
      set
        unlocked_at = now(),
        metadata = excluded.metadata;

    v_awarded_count := v_awarded_count + 1;
  end loop;

  update public.user_badges
  set metadata = jsonb_set(metadata, '{active}', 'false'::jsonb, true)
  where badge_id = 'weekly_top_100'
    and coalesce((metadata->>'active')::boolean, false) = true
    and not (user_id = any(v_winner_uids));

  get diagnostics v_expired_count = row_count;

  update public.player_profiles
  set
    equipped_badge_id = null,
    updated_at = now()
  where equipped_badge_id = 'weekly_top_100'
    and not (user_id = any(v_winner_uids));

  return jsonb_build_object(
    'settled', true,
    'week_label_full', v_week_label_full,
    'week_label_short', v_week_label_short,
    'expires_at', v_expires_iso,
    'awarded_count', v_awarded_count,
    'expired_count', v_expired_count
  );
end;
$$;

revoke all on function public.settle_weekly_top_100() from public, anon, authenticated;
grant execute on function public.settle_weekly_top_100() to service_role;

-- Safe pg_cron registration (never fails if pg_cron extension is not yet enabled)
do $$
declare
  v_job record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for v_job in
      select jobid from cron.job where jobname = 'pocket_arena_weekly_top_100'
    loop
      perform cron.unschedule(v_job.jobid);
    end loop;

    perform cron.schedule(
      'pocket_arena_weekly_top_100',
      '0 15 * * 0',
      'select public.settle_weekly_top_100();'
    );
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 8. Sealed Server-Only Per-Hand Stat Accumulator (service_role ONLY)
--    Writes strictly to public.room_match_stats (NEVER exposes mid-match counts!)
-- ----------------------------------------------------------------------------

create or replace function public.record_ranked_hand_stats(
  p_room_id uuid,
  p_hand_events jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.jwt() ->> 'role', current_setting('request.jwt.claim.role', true), '');
  v_room public.rooms%rowtype;
  v_evt record;
  v_player public.players%rowtype;
  v_uid uuid;
  v_cur jsonb;
  v_next jsonb;
  v_key text;
  v_delta integer;
  v_recorded integer := 0;
  v_counter_keys text[] := array[
    'hand_full_house',
    'bluff_master',
    'official_badbeat',
    'allin_winner_10',
    'hero_call',
    'hero_fold',
    'seven_two_curse',
    'river_miracle',
    'hand_quads',
    'royal_blood',
    'bust_kills'
  ];
begin
  if v_jwt_role <> 'service_role' then
    raise exception 'SERVICE_ROLE_ONLY';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id;

  if not found or v_room.is_ranked <> true or v_room.game_mode <> 'online' then
    return jsonb_build_object('recorded', 0, 'reason', 'NOT_RANKED_ROOM');
  end if;

  if p_hand_events is null or jsonb_typeof(p_hand_events) <> 'array' then
    return jsonb_build_object('recorded', 0);
  end if;

  for v_evt in select value from jsonb_array_elements(p_hand_events)
  loop
    select * into v_player
    from public.players
    where id = (v_evt.value->>'playerId')::uuid
      and room_id = p_room_id
      and is_bot = false
      and user_id is not null;

    if not found then
      continue;
    end if;

    v_uid := v_player.user_id;
    if not exists (select 1 from public.player_profiles where user_id = v_uid) then
      continue;
    end if;

    insert into public.room_match_stats (room_id, user_id, stats, updated_at)
    values (p_room_id, v_uid, '{}'::jsonb, now())
    on conflict (room_id, user_id) do nothing;

    select stats into v_cur
    from public.room_match_stats
    where room_id = p_room_id
      and user_id = v_uid
    for update;

    v_next := coalesce(v_cur, '{}'::jsonb);

    foreach v_key in array v_counter_keys
    loop
      v_delta := coalesce((v_evt.value->>v_key)::integer, 0);
      if v_delta > 0 then
        v_next := jsonb_set(
          v_next,
          array[v_key],
          to_jsonb(coalesce((v_next->>v_key)::integer, 0) + v_delta),
          true
        );
      end if;
    end loop;

    update public.room_match_stats
    set
      stats = v_next,
      updated_at = now()
    where room_id = p_room_id
      and user_id = v_uid;

    v_recorded := v_recorded + 1;
  end loop;

  return jsonb_build_object('recorded', v_recorded);
end;
$$;

revoke all on function public.record_ranked_hand_stats(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_ranked_hand_stats(uuid, jsonb) to service_role;

-- ----------------------------------------------------------------------------
-- 9. Match-End Atomic LP + 18-Badge Batch Flush + Daily Ticket:
--    public.settle_ranked_room_lp(p_room_id uuid)
--    - Runs ONLY once when status = 'finished' AND is_ranked = true AND lp_settled = false
--    - Keeps exact 6-player 2/2/2 LP settlement (+30/+15/+5/-5/-15/-30, 0 LP floor)
--    - Updates current_win_streak & best_win_streak
--    - Flushes ALL deferred room_match_stats counters + match-end evaluations into
--      user_badge_progress & user_badges (including metadata.count sync!)
--    - Awards Daily First 1st-Place AI God-Eye Ticket (KST date, max 10 cap)
--    - Deletes temporary room_match_stats & hand_action_events for this room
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
  v_missing record;
  v_fallback_nick text;
  v_player record;
  v_profile public.player_profiles%rowtype;
  v_stats jsonb;
  v_lp_before integer;
  v_base_delta integer;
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
  v_hands_played integer;
  v_preflop_folds integer;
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

  -- Ensure every human participant has a player_profiles row (collision-safe)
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

  -- Lock all human participant profiles in deterministic order
  perform 1
  from public.player_profiles pp
  where pp.user_id in (
    select p.user_id
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
  )
  order by pp.user_id asc
  for update;

  for v_player in
    select
      p.id,
      p.user_id,
      p.is_bot,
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
    -- AI bots NEVER touch player_profiles, badges, or tickets
    if v_player.is_bot or v_player.user_id is null then
      update public.players
      set finish_rank = v_player.resolved_rank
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
      and rms.user_id = v_player.user_id;

    v_stats := coalesce(v_stats, '{}'::jsonb);

    v_lp_before := coalesce(v_profile.lp, 1000);
    v_base_delta := v_lp_table[least(greatest(v_player.resolved_rank, 1), array_length(v_lp_table, 1))];
    v_lp_after := greatest(0, v_lp_before + v_base_delta);
    v_lp_delta := v_lp_after - v_lp_before;

    v_next_games := coalesce(v_profile.games_played, 0) + 1;
    v_next_wins := coalesce(v_profile.first_place_count, 0) + case when v_player.resolved_rank = 1 then 1 else 0 end;
    v_next_streak := case
      when v_player.resolved_rank = 1 then coalesce(v_profile.current_win_streak, 0) + 1
      else 0
    end;
    v_next_best_streak := greatest(coalesce(v_profile.best_win_streak, 0), v_next_streak);

    -- Daily First 1st-Place AI God-Eye Ticket (KST date, max 10 cap)
    v_earned_ticket := false;
    v_ticket_capped := false;
    v_next_tickets := coalesce(v_profile.god_eye_tickets, 0);
    v_next_reward_date := v_profile.last_first_win_reward_date;

    if v_player.resolved_rank = 1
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
      top3_count = top3_count + case when v_player.resolved_rank <= 3 then 1 else 0 end,
      current_win_streak = v_next_streak,
      best_win_streak = v_next_best_streak,
      god_eye_tickets = v_next_tickets,
      last_first_win_reward_date = v_next_reward_date,
      updated_at = now()
    where user_id = v_player.user_id;

    -- ========================================================================
    -- Match-End Batch Flush of ALL 17 Gameplay Badges (Zero mid-match leakage!)
    -- ========================================================================
    v_match_unlocked := '{}'::text[];
    v_hands_played := coalesce((v_stats->>'hands_played')::integer, 0);
    v_preflop_folds := coalesce((v_stats->>'preflop_folds')::integer, 0);
    v_dipped_5bb := coalesce((v_stats->>'dipped_below_5bb')::boolean, false);
    v_bust_kills := coalesce((v_stats->>'bust_kills')::integer, 0);

    -- [Common 1] first_ranked (milestone, no count)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', least(v_next_games, 1), 1, 1, false);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;

    -- [Common 2] first_win (milestone, no count)
    if v_next_wins >= 1 then
      v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_win', 1, 1, 1, false);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_win'); end if;
    end if;

    -- [Common 3] games_20 (cumulative N판, synced to games_played)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'games_20', v_next_games, v_next_games, 20, true);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'games_20'); end if;

    -- [Common 4] hand_full_house (cumulative, target 1)
    v_cnt := coalesce((v_stats->>'hand_full_house')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_full_house', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_full_house'); end if;
    end if;

    -- [Rare 5] bluff_master (cumulative, target 10)
    v_cnt := coalesce((v_stats->>'bluff_master')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'bluff_master', v_cnt, 10, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'bluff_master'); end if;
    end if;

    -- [Rare 6] official_badbeat (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'official_badbeat')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'official_badbeat', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'official_badbeat'); end if;
    end if;

    -- [Rare 7] ice_heart (cumulative, target 1: >= 15 hands, >= 70% preflop fold rate, rank <= 2)
    if v_player.resolved_rank <= 2
      and v_hands_played >= 15
      and (v_preflop_folds::numeric / greatest(1, v_hands_played)::numeric) >= 0.70 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'ice_heart', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'ice_heart'); end if;
    end if;

    -- [Rare 8] allin_winner_10 (cumulative, target 10)
    v_cnt := coalesce((v_stats->>'allin_winner_10')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'allin_winner_10', v_cnt, 10, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'allin_winner_10'); end if;
    end if;

    -- [Rare 9] table_reaper (cumulative, target 1: >= 3 direct bust kills in one match)
    if v_bust_kills >= 3 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'table_reaper', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'table_reaper'); end if;
    end if;

    -- [Epic 10] hero_call (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'hero_call')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_call', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_call'); end if;
    end if;

    -- [Epic 11] hero_fold (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'hero_fold')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_fold', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_fold'); end if;
    end if;

    -- [Epic 12] phoenix (cumulative, target 1: dipped <= 5 BB alive & won 1st place)
    if v_player.resolved_rank = 1 and v_dipped_5bb then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'phoenix', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'phoenix'); end if;
    end if;

    -- [Epic 13] win_streak_3 (best_record N연승: progress = current_win_streak, badge count = best_win_streak)
    v_did_unlock := private.sync_absolute_badge(
      v_player.user_id,
      'win_streak_3',
      v_next_streak,
      v_next_best_streak,
      3,
      true
    );
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'win_streak_3'); end if;

    -- [Epic 14] seven_two_curse (cumulative, target 1)
    v_cnt := coalesce((v_stats->>'seven_two_curse')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'seven_two_curse', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'seven_two_curse'); end if;
    end if;

    -- [Epic 15] river_miracle (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'river_miracle')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'river_miracle', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'river_miracle'); end if;
    end if;

    -- [Epic 16] hand_quads (cumulative, target 3)
    v_cnt := coalesce((v_stats->>'hand_quads')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_quads', v_cnt, 3, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_quads'); end if;
    end if;

    -- [Legendary 18] royal_blood (cumulative, target 1)
    v_cnt := coalesce((v_stats->>'royal_blood')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'royal_blood', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'royal_blood'); end if;
    end if;

    update public.players
    set
      finish_rank = v_player.resolved_rank,
      lp_before = v_lp_before,
      lp_delta = v_lp_delta,
      lp_after = v_lp_after,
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

  -- Clean up sealed temporary tables & matched queue rows once match is settled
  delete from public.room_match_stats where room_id = p_room_id;
  delete from public.hand_action_events where room_id = p_room_id;
  delete from public.ranked_queue
  where matched_room_id = p_room_id
    and status = 'matched';

  return jsonb_build_object(
    'settled', true,
    'settled_players', v_settled_count
  );
end;
$$;

revoke all on function public.settle_ranked_room_lp(uuid) from public, anon, authenticated;
grant execute on function public.settle_ranked_room_lp(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 10. Upgrade settle_online_hand, reveal_showdown_cards, Server Action Trigger
--     & commit_game_state
--     - Keeps EXACT existing RPC signatures (zero breaking changes!)
--     - Accumulates hands_played, dipped_below_5bb, and _handBadgeEvents ONLY
--       in sealed public.room_match_stats (never in Realtime tables!)
--     - Strips _handBadgeEvents before persisting hand_settlements.result_json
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
  v_p record;
  v_cur_stats jsonb;
  v_next_stats jsonb;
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

  -- Official Ranked ONLY: record hands_played & dipped_below_5bb into SEALED room_match_stats
  if v_room.is_ranked then
    v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

    for v_p in
      select p.user_id, p.chips, p.hand_start_chips
      from public.players p
      where p.room_id = p_room_id
        and p.is_bot = false
        and p.user_id is not null
        and p.is_eliminated = false
        and p.hand_start_chips > 0
    loop
      if not exists (select 1 from public.player_profiles where user_id = v_p.user_id) then
        continue;
      end if;

      insert into public.room_match_stats (room_id, user_id, stats, updated_at)
      values (p_room_id, v_p.user_id, '{}'::jsonb, now())
      on conflict (room_id, user_id) do nothing;

      select stats into v_cur_stats
      from public.room_match_stats
      where room_id = p_room_id
        and user_id = v_p.user_id
      for update;

      v_next_stats := coalesce(v_cur_stats, '{}'::jsonb)
        || jsonb_build_object(
          'hands_played',
          coalesce((v_cur_stats->>'hands_played')::integer, 0) + 1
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
        and user_id = v_p.user_id;
    end loop;

    if p_result_json ? '_handBadgeEvents' then
      perform public.record_ranked_hand_stats(p_room_id, p_result_json->'_handBadgeEvents');
    end if;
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
    and chips > 0;

  for v_elim in
    select id, hand_start_chips
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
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
    v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
    if not coalesce((v_bot_end->>'finished')::boolean, false) then
      perform public.check_and_finalize_forfeit_victory(p_room_id);
    end if;
  end if;

  return p_result_json - '_handBadgeEvents';
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- Update reveal_showdown_cards: mark all_in_before_river = true when revealing before River (< 5 board cards)
create or replace function public.reveal_showdown_cards(
  p_room_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_contender_count integer;
  v_updated_count integer;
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
    raise exception 'NOT_ONLINE_MODE';
  end if;

  if v_room.status <> 'playing' or v_room.hand_number < 1 then
    raise exception 'HAND_NOT_ACTIVE';
  end if;

  select count(*)
  into v_contender_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false;

  if v_contender_count <= 1 then
    return false;
  end if;

  update public.player_hole_cards hc
  set is_revealed = true
  from public.players p
  where hc.room_id = p_room_id
    and hc.hand_number = v_room.hand_number
    and p.room_id = p_room_id
    and p.id = hc.player_id
    and p.is_eliminated = false
    and p.is_folded = false
    and hc.is_revealed = false;

  get diagnostics v_updated_count = row_count;

  if v_updated_count > 0 or coalesce(cardinality(v_room.community_cards), 0) < 5 then
    update public.rooms
    set
      all_in_before_river = case
        when coalesce(cardinality(community_cards), 0) < 5 then true
        else all_in_before_river
      end,
      updated_at = now()
    where id = p_room_id;
  end if;

  return v_updated_count > 0;
end;
$$;

revoke all on function public.reveal_showdown_cards(uuid) from public, anon;
grant execute on function public.reveal_showdown_cards(uuid) to authenticated;

-- Sealed Server-Side Trigger on public.players (AFTER UPDATE):
-- Fires BEFORE commit_game_state updates public.rooms, so rooms still holds exact pre-action
-- street, pot, current_bet, current_turn_seat, and last_aggressor_seat!
-- 1. Preflop folds -> increments sealed public.room_match_stats.preflop_folds
-- 2. Turn/River bet/raise/call/fold -> records sealed public.hand_action_events
drop trigger if exists trg_track_ranked_preflop_fold on public.players;
drop function if exists private.track_ranked_preflop_fold();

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
begin
  select * into v_room
  from public.rooms
  where id = new.room_id;

  -- Strictly official ranked playing rooms ONLY
  if not found
    or v_room.is_ranked <> true
    or v_room.game_mode <> 'online'
    or v_room.status <> 'playing'
    or v_room.hand_number < 1 then
    return null;
  end if;

  -- 1. Preflop fold -> sealed room_match_stats.preflop_folds (for ice_heart)
  if v_room.street = 'preflop'
    and old.is_folded = false
    and new.is_folded = true
    and new.is_bot = false
    and new.user_id is not null
    and old.is_eliminated = false then
    if exists (select 1 from public.player_profiles where user_id = new.user_id) then
      insert into public.room_match_stats (room_id, user_id, stats, updated_at)
      values (new.room_id, new.user_id, jsonb_build_object('preflop_folds', 1), pg_catalog.now())
      on conflict (room_id, user_id) do update
        set
          stats = jsonb_set(
            coalesce(public.room_match_stats.stats, '{}'::jsonb),
            '{preflop_folds}',
            to_jsonb(coalesce((public.room_match_stats.stats->>'preflop_folds')::integer, 0) + 1),
            true
          ),
          updated_at = pg_catalog.now();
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
    v_is_forced := (
      coalesce(new.consecutive_timeouts, 0) > coalesce(old.consecutive_timeouts, 0)
      or coalesce(new.has_left, false) = true
      or coalesce(new.is_sitting_out, false) = true
    );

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

drop trigger if exists trg_track_ranked_player_action on public.players;
create trigger trg_track_ranked_player_action
  after update of is_folded, total_hand_bet on public.players
  for each row
  when (
    (old.is_folded = false and new.is_folded = true)
    or (new.total_hand_bet > old.total_hand_bet)
  )
  execute function private.track_ranked_player_action();

revoke all on function private.track_ranked_player_action() from public, anon, authenticated;

-- Update commit_game_state: preserve SECURITY INVOKER, remove match_stats ref, track all_in_before_river
create or replace function public.commit_game_state(
  p_room_id uuid,
  p_expected_version integer,
  p_room_patch jsonb,
  p_players_patch jsonb
)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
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
$$;

grant execute on function public.commit_game_state(uuid, integer, jsonb, jsonb) to authenticated;
