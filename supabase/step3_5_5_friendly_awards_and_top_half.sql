-- ============================================================================
-- Step 3-5.5: Official Ranked Top-Half Cut (7 Skill Badges) +
--             Friendly Room Exclusive Session Awards (Realtime Synced)
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 핵심 원칙:
--   1. 공식 랭크전(is_ranked = true): 실력 훈장 7종은 순방(finish_rank <= ceil(total/2)) 시에만 반영.
--   2. 친선전(is_ranked = false AND game_mode = 'online'): AI 봇·게스트 포함 전원 room_match_stats로
--      임시 집계 후 매치 종료 시 rooms.session_awards(일회성)에만 저장.
--      user_badges / user_badge_progress / player_profiles에는 절대 쓰지 않음!
--   3. 오프라인 칩 보드(game_mode = 'offline') 완전 격리.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions: rooms.session_awards & player_id-keyed room_match_stats
-- ----------------------------------------------------------------------------

alter table public.rooms
  add column if not exists session_awards jsonb null;

-- Rebuild sealed temporary table `public.room_match_stats` keyed by (room_id, player_id)
-- so friendly room AI bots (user_id IS NULL) & guests without player_profiles never hit FK errors.
drop table if exists public.room_match_stats cascade;

create table public.room_match_stats (
  room_id uuid not null references public.rooms(id) on delete cascade,
  player_id uuid not null references public.players(id) on delete cascade,
  user_id uuid null,
  stats jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (room_id, player_id)
);

create index if not exists idx_room_match_stats_room_user
  on public.room_match_stats (room_id, user_id)
  where user_id is not null;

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
end $$;

-- ----------------------------------------------------------------------------
-- 2. Sealed Per-Hand Stat Accumulator (Ranked Humans + Friendly All Players)
--    Replaces record_ranked_hand_stats with player_id keying & pots_won counter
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
    'bust_kills',
    'pots_won'
  ];
begin
  if v_jwt_role <> 'service_role' then
    raise exception 'SERVICE_ROLE_ONLY';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id;

  -- Strictly online rooms ONLY (offline board completely isolated)
  if not found or v_room.game_mode <> 'online' then
    return jsonb_build_object('recorded', 0, 'reason', 'NOT_ONLINE_ROOM');
  end if;

  if p_hand_events is null or jsonb_typeof(p_hand_events) <> 'array' then
    return jsonb_build_object('recorded', 0);
  end if;

  for v_evt in select value from jsonb_array_elements(p_hand_events)
  loop
    select * into v_player
    from public.players
    where id = (v_evt.value->>'playerId')::uuid
      and room_id = p_room_id;

    if not found then
      continue;
    end if;

    -- Official Ranked: strictly human players with user_id ONLY (bots never tracked)
    if v_room.is_ranked = true and (v_player.is_bot = true or v_player.user_id is null) then
      continue;
    end if;

    insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
    values (p_room_id, v_player.id, v_player.user_id, '{}'::jsonb, now())
    on conflict (room_id, player_id) do nothing;

    select stats into v_cur
    from public.room_match_stats
    where room_id = p_room_id
      and player_id = v_player.id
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
      and player_id = v_player.id;

    v_recorded := v_recorded + 1;
  end loop;

  return jsonb_build_object('recorded', v_recorded);
end;
$$;

revoke all on function public.record_ranked_hand_stats(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_ranked_hand_stats(uuid, jsonb) to service_role;

-- ----------------------------------------------------------------------------
-- 3. Friendly-Only Ephemeral Session Awards Calculator (Zero Permanent Writes!)
--    - Computes up to 4 session highlights (max 2 per player -> anti-monopoly)
--    - Fallback: 1 award ('오늘의 칩 포식자') if no highlight events occurred
--    - NEVER touches user_badges, user_badge_progress, or player_profiles!
--    - Cleans up room_match_stats & hand_action_events for this room
-- ----------------------------------------------------------------------------

create or replace function public.finalize_friendly_session_awards(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.rooms%rowtype;
  v_awards jsonb := '[]'::jsonb;
  v_player_counts jsonb := '{}'::jsonb;
  v_award_total integer := 0;
  v_cand record;
  v_detail text;
begin
  select * into v_room
  from public.rooms
  where id = p_room_id;

  if not found or v_room.game_mode <> 'online' or v_room.is_ranked = true then
    return null;
  end if;

  if v_room.session_awards is not null then
    return v_room.session_awards;
  end if;

  -- Helper pattern: for each of 8 candidates in priority order, select top qualifier
  -- with fewer than 2 awards already (tie-break: fewer awards -> higher finish_rank -> chips -> seat)

  -- 1. 오늘의 블러프 왕 (bluff_master >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'bluff_master')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'bluff_master')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'bluff_king',
        'title', '오늘의 블러프 왕',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '블러핑 ' || v_cand.metric::text || '회 성공'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 2. 오늘의 억까왕 (official_badbeat >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'official_badbeat')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'official_badbeat')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'badbeat_king',
        'title', '오늘의 억까왕',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '리버 역전패 ' || v_cand.metric::text || '회'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 3. 최고의 히어로 콜 (hero_call >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'hero_call')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'hero_call')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'hero_call_king',
        'title', '최고의 히어로 콜',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '블러프 적발 ' || v_cand.metric::text || '회'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 4. 신의 직관 (hero_fold >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'hero_fold')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'hero_fold')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'god_intuition',
        'title', '신의 직관',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '투페어 이상 칼폴드 ' || v_cand.metric::text || '회'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 5. 인간 불사조 (dipped_below_5bb = true AND 1st place)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      1 as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and p.finish_rank = 1
      and coalesce((rms.stats->>'dipped_below_5bb')::boolean, false) = true
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'human_phoenix',
        'title', '인간 불사조',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', 1,
        'detail', '5 BB 이하 위기에서 대역전 우승'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 6. 7-2의 광인 (seven_two_curse >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'seven_two_curse')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'seven_two_curse')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'seven_two_maniac',
        'title', '7-2의 광인',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '7-2o로 10 BB+ 팟 ' || v_cand.metric::text || '회 획득'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 7. 테이블 학살자 (bust_kills >= 2)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'bust_kills')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'bust_kills')::integer, 0) >= 2
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'table_reaper',
        'title', '테이블 학살자',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '상대 ' || v_cand.metric::text || '명 직접 탈락'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 8. 올인 야수 (allin_winner_10 >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'allin_winner_10')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'allin_winner_10')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'allin_beast',
        'title', '올인 야수',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '올인 쇼다운 ' || v_cand.metric::text || '회 승리'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- Minimal fallback (only if 0 special awards occurred): '오늘의 칩 포식자' (top pots_won)
  if v_award_total = 0 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'pots_won')::integer, 0) as metric
    into v_cand
    from public.players p
    left join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
    order by
      metric desc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_detail := case
        when v_cand.metric > 0 then '총 ' || v_cand.metric::text || '개 팟 획득'
        else '최종 테이블 칩 선두'
      end;

      v_awards := jsonb_build_array(jsonb_build_object(
        'awardId', 'chip_predator',
        'title', '오늘의 칩 포식자',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', greatest(v_cand.metric, 1),
        'detail', v_detail
      ));
    end if;
  end if;

  -- Clean up temporary sealed tables after computing friendly session awards
  delete from public.room_match_stats where room_id = p_room_id;
  delete from public.hand_action_events where room_id = p_room_id;

  return v_awards;
end;
$$;

revoke all on function public.finalize_friendly_session_awards(uuid) from public, anon, authenticated;
grant execute on function public.finalize_friendly_session_awards(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 4. Room Status Transition Trigger:
--    - On Friendly Online finish (normal, forfeit, or bot-practice end):
--      automatically computes & embeds NEW.session_awards in the SAME atomic UPDATE!
--    - On Fresh Start / Restart (waiting|finished -> playing):
--      resets NEW.session_awards = NULL and purges stale room_match_stats/hand_action_events.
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

  -- Starting or restarting a game: clear previous ephemeral stats & session awards
  if old.status <> 'playing' and new.status = 'playing' then
    new.session_awards := null;
    delete from public.room_match_stats where room_id = new.id;
    delete from public.hand_action_events where room_id = new.id;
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

drop trigger if exists trg_handle_room_session_lifecycle on public.rooms;
create trigger trg_handle_room_session_lifecycle
  before update of status on public.rooms
  for each row
  when (old.status is distinct from new.status)
  execute function private.handle_room_session_lifecycle();

revoke all on function private.handle_room_session_lifecycle() from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 5. Update Official Ranked Settlement (`settle_ranked_room_lp`) with Top-Half Cut:
--    - Top-Half Cutoff: resolved_rank <= ceil(total_players / 2.0)
--    - 7 Skill Badges gated strictly by Top-Half:
--      bluff_master, allin_winner_10, table_reaper, hero_call, hero_fold,
--      seven_two_curse, river_miracle
--    - 6 Unconditional Badges unchanged:
--      official_badbeat, first_ranked, games_20, hand_full_house, hand_quads, royal_blood
--    - 5 Existing Top-Rank / Weekly Badges unchanged:
--      first_win, phoenix, win_streak_3, ice_heart, weekly_top_100
--    - Joins room_match_stats via player_id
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

  select count(*) into v_total_players
  from public.players
  where room_id = p_room_id;

  -- Top-Half Cut: ceil(totalPlayers / 2) -> 6p: <=3, 4p: <=2, 2p: <=1
  v_top_half_cutoff := ceil(greatest(v_total_players, 1)::numeric / 2.0)::integer;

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
      and rms.player_id = v_player.id;

    v_stats := coalesce(v_stats, '{}'::jsonb);
    v_is_top_half := (v_player.resolved_rank <= v_top_half_cutoff);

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
    -- Match-End Batch Flush of ALL 17 Gameplay Badges (with Top-Half Cut!)
    -- ========================================================================
    v_match_unlocked := '{}'::text[];
    v_hands_played := coalesce((v_stats->>'hands_played')::integer, 0);
    v_preflop_folds := coalesce((v_stats->>'preflop_folds')::integer, 0);
    v_dipped_5bb := coalesce((v_stats->>'dipped_below_5bb')::boolean, false);
    v_bust_kills := coalesce((v_stats->>'bust_kills')::integer, 0);

    -- [Unconditional 1/6] first_ranked (milestone, no count)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', least(v_next_games, 1), 1, 1, false);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;

    -- [Top-Rank 1/5] first_win (rank 1 milestone, no count)
    if v_next_wins >= 1 then
      v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_win', 1, 1, 1, false);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_win'); end if;
    end if;

    -- [Unconditional 2/6] games_20 (cumulative N판)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'games_20', v_next_games, v_next_games, 20, true);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'games_20'); end if;

    -- [Unconditional 3/6] hand_full_house (probability hand, no Top-Half gate)
    v_cnt := coalesce((v_stats->>'hand_full_house')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_full_house', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_full_house'); end if;
    end if;

    -- [Top-Half Skill 1/7] bluff_master
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'bluff_master')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'bluff_master', v_cnt, 10, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'bluff_master'); end if;
      end if;
    end if;

    -- [Unconditional 4/6] official_badbeat (no Top-Half gate!)
    v_cnt := coalesce((v_stats->>'official_badbeat')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'official_badbeat', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'official_badbeat'); end if;
    end if;

    -- [Top-Rank 2/5] ice_heart (rank <= 2, >= 15 hands, >= 70% preflop fold rate)
    if v_player.resolved_rank <= 2
      and v_hands_played >= 15
      and (v_preflop_folds::numeric / greatest(1, v_hands_played)::numeric) >= 0.70 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'ice_heart', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'ice_heart'); end if;
    end if;

    -- [Top-Half Skill 2/7] allin_winner_10
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'allin_winner_10')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'allin_winner_10', v_cnt, 10, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'allin_winner_10'); end if;
      end if;
    end if;

    -- [Top-Half Skill 3/7] table_reaper (>= 3 direct bust kills in one match + Top-Half)
    if v_is_top_half and v_bust_kills >= 3 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'table_reaper', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'table_reaper'); end if;
    end if;

    -- [Top-Half Skill 4/7] hero_call
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'hero_call')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_call', v_cnt, 5, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_call'); end if;
      end if;
    end if;

    -- [Top-Half Skill 5/7] hero_fold
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'hero_fold')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_fold', v_cnt, 5, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_fold'); end if;
      end if;
    end if;

    -- [Top-Rank 3/5] phoenix (rank 1 + dipped <= 5 BB alive)
    if v_player.resolved_rank = 1 and v_dipped_5bb then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'phoenix', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'phoenix'); end if;
    end if;

    -- [Top-Rank 4/5] win_streak_3 (rank 1 streak)
    v_did_unlock := private.sync_absolute_badge(
      v_player.user_id,
      'win_streak_3',
      v_next_streak,
      v_next_best_streak,
      3,
      true
    );
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'win_streak_3'); end if;

    -- [Top-Half Skill 6/7] seven_two_curse
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'seven_two_curse')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'seven_two_curse', v_cnt, 1, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'seven_two_curse'); end if;
      end if;
    end if;

    -- [Top-Half Skill 7/7] river_miracle
    if v_is_top_half then
      v_cnt := coalesce((v_stats->>'river_miracle')::integer, 0);
      if v_cnt > 0 then
        v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'river_miracle', v_cnt, 5, true);
        if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'river_miracle'); end if;
      end if;
    end if;

    -- [Unconditional 5/6] hand_quads (probability hand, no Top-Half gate)
    v_cnt := coalesce((v_stats->>'hand_quads')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_quads', v_cnt, 3, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_quads'); end if;
    end if;

    -- [Unconditional 6/6] royal_blood (probability hand, no Top-Half gate)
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

  -- Clean up sealed temporary tables & matched queue rows once ranked match settles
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
-- 6. Update settle_online_hand & Player Action Trigger for Friendly + Ranked Online
--    - Accumulates room_match_stats (by player_id) for ALL online rooms (ranked + friendly)
--    - Official Ranked ONLY calls settle_ranked_room_lp (permanent LP/badges/tickets)
--    - Friendly Online ONLY computes ephemeral rooms.session_awards via lifecycle trigger
--      (NEVER writes to user_badges / user_badge_progress / player_profiles!)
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

  -- Record hands_played, dipped_below_5bb, and _handBadgeEvents into SEALED room_match_stats
  -- (Ranked: humans only; Friendly: all seated players incl. bots & guests for ephemeral session awards)
  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

  for v_p in
    select p.id as player_id, p.user_id, p.is_bot, p.chips, p.hand_start_chips
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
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

  -- Note: when v_next_status = 'finished' and is_ranked = false,
  -- trg_handle_room_session_lifecycle computes NEW.session_awards atomically here!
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

-- Update player action trigger to cover BOTH official ranked & friendly online rooms
-- (keyed by player_id in room_match_stats; offline chip board remains 100% isolated)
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

  -- Strictly online playing rooms ONLY (offline chip board 100% excluded)
  if not found
    or v_room.game_mode <> 'online'
    or v_room.status <> 'playing'
    or v_room.hand_number < 1 then
    return null;
  end if;

  -- 1. Preflop fold -> sealed room_match_stats.preflop_folds (keyed by player_id)
  if v_room.street = 'preflop'
    and old.is_folded = false
    and new.is_folded = true
    and old.is_eliminated = false then
    if v_room.is_ranked = false or (new.is_bot = false and new.user_id is not null) then
      insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
      values (new.room_id, new.id, new.user_id, jsonb_build_object('preflop_folds', 1), pg_catalog.now())
      on conflict (room_id, player_id) do update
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

revoke all on function private.track_ranked_player_action() from public, anon, authenticated;
