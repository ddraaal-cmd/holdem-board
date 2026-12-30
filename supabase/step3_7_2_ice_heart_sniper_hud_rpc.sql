-- ============================================================================
-- Step 3-7.2: Zero-Trust Own-Only RPC for '얼음 심장' Sniper Mini HUD
--   - Keeps `public.room_match_stats` 100% sealed (RLS enabled, ZERO policies,
--     all direct client grants revoked — no other stats or players ever exposed).
--   - Exposes ONLY `public.get_my_ice_heart_status(p_room_id uuid)` returning
--     the authenticated caller's own `{ consecutive_preflop_folds,
--     ice_heart_snipe_count, is_armed }` in an active Official Ranked match.
--   - Prerequisites: `supabase/step3_7_1_ice_heart_sniper_rework.sql`
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 참고: `settle-hand` Edge Function은 변경 없음 (재배포 불필요)
-- ============================================================================

create or replace function public.get_my_ice_heart_status(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room_ok boolean := false;
  v_player_id uuid;
  v_is_eliminated boolean := false;
  v_stats jsonb := '{}'::jsonb;
  v_consec integer := 0;
  v_snipe integer := 0;
  v_is_armed boolean := false;
begin
  if v_uid is null or p_room_id is null then
    return jsonb_build_object(
      'consecutive_preflop_folds', 0,
      'ice_heart_snipe_count', 0,
      'is_armed', false
    );
  end if;

  -- Official Ranked active playing rooms ONLY (friendly & offline 100% excluded)
  select exists (
    select 1
    from public.rooms r
    where r.id = p_room_id
      and r.game_mode = 'online'
      and r.is_ranked = true
      and r.status = 'playing'
  )
  into v_room_ok;

  if not v_room_ok then
    return jsonb_build_object(
      'consecutive_preflop_folds', 0,
      'ice_heart_snipe_count', 0,
      'is_armed', false
    );
  end if;

  -- Strictly verify caller is a seated human player in this room (NEVER expose others/bots)
  select p.id, p.is_eliminated
  into v_player_id, v_is_eliminated
  from public.players p
  where p.room_id = p_room_id
    and p.user_id = v_uid
    and p.is_bot = false
  limit 1;

  if not found or v_player_id is null then
    return jsonb_build_object(
      'consecutive_preflop_folds', 0,
      'ice_heart_snipe_count', 0,
      'is_armed', false
    );
  end if;

  -- PK index lookup (room_id, player_id) on sealed public.room_match_stats
  -- Projects ONLY Ice Heart sniper fields (never leaks bluff/hero_fold/etc.)
  select coalesce(rms.stats, '{}'::jsonb)
  into v_stats
  from public.room_match_stats rms
  where rms.room_id = p_room_id
    and rms.player_id = v_player_id;

  v_consec := greatest(0, coalesce((v_stats->>'consecutive_preflop_folds')::integer, 0));
  v_snipe := greatest(0, coalesce((v_stats->>'ice_heart_snipe_count')::integer, 0));
  v_is_armed := (not coalesce(v_is_eliminated, false)) and v_consec >= 3 and v_snipe = 0;

  return jsonb_build_object(
    'consecutive_preflop_folds', v_consec,
    'ice_heart_snipe_count', v_snipe,
    'is_armed', v_is_armed
  );
end;
$$;

revoke all on function public.get_my_ice_heart_status(uuid) from public, anon, authenticated;
grant execute on function public.get_my_ice_heart_status(uuid) to authenticated, service_role;
