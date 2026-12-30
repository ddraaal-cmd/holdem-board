-- ============================================================================
-- Step 3-5.6: Personal Overall Ranked Standing & Top Percentile RPC
--             (`public.get_my_ranked_standing`)
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 원칙:
--   - Top 100 리더보드(get_ranked_leaderboard)의 10판 이상 기준은 그대로 유지
--   - 본인 전체 순위·상위 % 모수만 실제 유저(AI 봇 제외) 중 1판 이상(games_played >= 1)으로 분리
--   - 정렬 순서는 get_ranked_leaderboard와 100% 동일:
--     lp DESC, first_place_count DESC, games_played DESC, created_at ASC
-- ============================================================================

create index if not exists idx_player_profiles_standing_pool
  on public.player_profiles (lp desc, first_place_count desc, games_played desc, created_at asc)
  where games_played >= 1;

create or replace function public.get_my_ranked_standing()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.player_profiles%rowtype;
  v_lp integer := 1000;
  v_games integer := 0;
  v_wins integer := 0;
  v_my_rank bigint := null;
  v_total_players bigint := 0;
  v_top_percent numeric := null;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_profile
  from public.player_profiles
  where user_id = v_uid;

  if found then
    v_lp := coalesce(v_profile.lp, 1000);
    v_games := coalesce(v_profile.games_played, 0);
    v_wins := coalesce(v_profile.first_place_count, 0);
  end if;

  -- Population strictly includes real human users (player_profiles never stores AI bots)
  -- who have completed at least 1 official ranked match (games_played >= 1).
  with ranked_pool as (
    select
      pp.user_id,
      row_number() over (
        order by
          pp.lp desc,
          pp.first_place_count desc,
          pp.games_played desc,
          pp.created_at asc
      )::bigint as rank_num
    from public.player_profiles pp
    where pp.games_played >= 1
  )
  select
    (select count(*)::bigint from ranked_pool),
    case
      when v_games >= 1 then (
        select rp.rank_num
        from ranked_pool rp
        where rp.user_id = v_uid
        limit 1
      )
      else null
    end
  into v_total_players, v_my_rank;

  if v_my_rank is not null and v_total_players >= 1 then
    v_top_percent := greatest(
      0.1,
      round((v_my_rank::numeric / v_total_players::numeric) * 100, 1)
    );
  end if;

  return jsonb_build_object(
    'lp', v_lp,
    'ranked_games_played', v_games,
    'ranked_wins', v_wins,
    'my_rank', v_my_rank,
    'total_ranked_players', v_total_players,
    'top_percent', v_top_percent
  );
end;
$$;

revoke all on function public.get_my_ranked_standing() from public, anon;
grant execute on function public.get_my_ranked_standing() to authenticated;
