-- ============================================================================
-- [실서버 선반영 완료(재실행 불필요)]
-- Step 4-7: God's Eye Read RPCs (`get_my_god_eye_quota`, `get_my_recent_matches`)
--           Safe Fallback for Unauthenticated (`anon` / `v_uid is null`) Calls
--
-- 상태 안내:
--   - 실서버 선반영 완료(재실행 불필요)
--   - 실서버 Supabase에 이미 선반영된 2개 RPC 변경 사항 및 권한 설정을
--     로컬 `supabase/migrations` 이력에 동일하게 동기화하기 위한 파일입니다.
--   - 추후 신규 환경 구축 또는 마이그레이션 재적용 시 `step4_1` / `step4_6`의
--     구버전 정의가 실서버 변경분을 덮어씌우지 않도록 최신 기준을 유지합니다.
--   - (중복 실행 안전 / Idempotent)
--
-- 변경 요약:
--   1. `public.get_my_god_eye_quota()`
--      - `v_uid is null`일 때 `AUTH_REQUIRED` 예외 대신 기본 쿼터 JSON
--        (`daily_free_limit: 2`, `daily_free_used: 0`, `daily_free_remaining: 2`,
--         `stored_tickets: 0`, `next_reset_at: v_next_reset_iso`)을 즉시 반환.
--      - `GRANT EXECUTE ON FUNCTION public.get_my_god_eye_quota() TO anon, authenticated;`
--        (및 기존 `service_role` 권한 유지)
--   2. `public.get_my_recent_matches(integer)`
--      - Step 4-6의 `(rep.room_id = m.room_id AND rep.user_id = v_uid)` 조인을
--        그대로 유지하면서 `v_uid is null`일 때 `AUTH_REQUIRED` 예외 대신
--        `'[]'::jsonb`를 즉시 반환.
--      - `GRANT EXECUTE ON FUNCTION public.get_my_recent_matches(integer) TO anon, authenticated;`
--        (및 기존 `service_role` 권한 유지)
-- ============================================================================

-- 1. `public.get_my_god_eye_quota()`: return default quota JSON when `v_uid is null`
create or replace function public.get_my_god_eye_quota()
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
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
    return jsonb_build_object(
      'daily_free_limit', 2,
      'daily_free_used', 0,
      'daily_free_remaining', 2,
      'stored_tickets', 0,
      'next_reset_at', v_next_reset_iso
    );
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
$function$;

revoke all on function public.get_my_god_eye_quota() from public;
grant execute on function public.get_my_god_eye_quota() to anon, authenticated;
grant execute on function public.get_my_god_eye_quota() to service_role;

-- 2. `public.get_my_recent_matches(integer)`: return `'[]'::jsonb` when `v_uid is null`
create or replace function public.get_my_recent_matches(p_limit integer default 10)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_limit integer := least(10, greatest(1, coalesce(p_limit, 10)));
  v_result jsonb := '[]'::jsonb;
begin
  if v_uid is null then
    return '[]'::jsonb;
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
    left join public.match_god_eye_reports rep
      on rep.room_id = m.room_id
     and rep.user_id = v_uid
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
$function$;

revoke all on function public.get_my_recent_matches(integer) from public;
grant execute on function public.get_my_recent_matches(integer) to anon, authenticated;
grant execute on function public.get_my_recent_matches(integer) to service_role;
