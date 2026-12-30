-- ============================================================================
-- Step 3-6: Universal 20s 6-Max Expanding Ranked Matchmaking,
--           Tiered Ranked AI Backfill (1,420 LP Cap Brake),
--           4-Persona Server AI Brain, Table-Avg Elo Adjustment,
--           & Beginner 3-Game Shield
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 핵심 보안 및 회귀 방지 원칙:
--   1. 랭크 AI 봇은 `player_profiles`, `user_badges`, `user_badge_progress`,
--      `get_ranked_leaderboard`, `get_my_ranked_standing`, `settle_weekly_top_100`에
--      절대 저장·집계되지 않는다.
--   2. `player_hole_cards` Zero-Trust RLS 유지: 봇 홀카드는 서버(SECURITY DEFINER)
--      내부에서만 평가하며 쇼다운 전까지 클라이언트에 1바이트도 노출되지 않는다.
--   3. `try_match_ranked_queue`는 `pg_advisory_xact_lock`으로 동시 매칭 중복을 원천 차단.
--   4. `settle_ranked_room_lp` 및 `settle_online_hand`는 클라이언트 직접 호출 전면 차단 유지.
--   5. 오프라인 칩 보드, 친선·연습방 봇/어워즈/공유카드, 18종 훈장(순방 컷) 100% 보존.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions on public.players
--    - Ranked AI public metadata (shared identically across all human clients)
--    - Per-match Elo adjustment & Beginner 3-Game Shield snapshot columns
-- ----------------------------------------------------------------------------

alter table public.players
  add column if not exists bot_lp integer null
  check (bot_lp is null or (bot_lp >= 0 and bot_lp <= 3000));

alter table public.players
  add column if not exists bot_persona text null;

alter table public.players
  drop constraint if exists players_bot_persona_check;

alter table public.players
  add constraint players_bot_persona_check
  check (bot_persona is null or bot_persona in ('rookie', 'regular', 'tag', 'shark'));

alter table public.players
  add column if not exists bot_badge_id text null;

alter table public.players
  add column if not exists bot_badge_count integer null
  check (bot_badge_count is null or bot_badge_count >= 0);

-- Elo & Beginner Shield post-match settlement snapshots (ephemeral per-room record)
alter table public.players
  add column if not exists lp_base_delta integer null;

alter table public.players
  add column if not exists lp_elo_delta integer null;

alter table public.players
  add column if not exists lp_shield_applied boolean not null default false;

alter table public.players
  add column if not exists lp_table_avg integer null
  check (lp_table_avg is null or lp_table_avg >= 0);

-- Index to speed up ranked queue LP/time lookup
create index if not exists idx_ranked_queue_waiting_lp_joined
  on public.ranked_queue (joined_at asc, lp)
  where status = 'waiting';

-- ----------------------------------------------------------------------------
-- 2. Internal Helper: Natural Ranked AI Profile Generator (private schema ONLY)
--    - 68 Korean/English natural nicknames (ZERO Bot/AI/CPU words, unique per room)
--    - Virtual LP clamped to [850, p_bot_lp_cap(1420)]
--      * Novice rooms (all humans < 3 ranked games): 950 ~ 1,040 LP
--      * High-tier rooms (human avg LP > 1,400): 1,380 ~ 1,420 LP spread
--      * Standard rooms: human_avg_lp ± 80 LP, clamped [850, 1420]
--    - 4 Personas: rookie / regular / tag / shark (human_avg >= 1400 -> shark)
--    - Tiered Badge Probability: rookie 45%, regular 70%, tag 80%, shark 90%
--    - NEVER assigns `weekly_top_100` to AI bots!
-- ----------------------------------------------------------------------------

create or replace function private.pick_ranked_bot_badge(
  p_persona text
)
returns table (
  badge_id text,
  badge_count integer
)
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_equip_prob numeric;
  v_pool text[];
  v_pick text;
  v_cnt integer := null;
begin
  v_equip_prob := case p_persona
    when 'rookie' then 0.45
    when 'regular' then 0.70
    when 'tag' then 0.80
    when 'shark' then 0.90
    else 0.60
  end;

  if pg_catalog.random() >= v_equip_prob then
    return query select null::text, null::integer;
    return;
  end if;

  -- Strictly excludes `weekly_top_100` across ALL persona pools!
  if p_persona = 'rookie' then
    v_pool := array[
      'first_ranked',
      'first_win',
      'hand_full_house',
      'official_badbeat',
      'seven_two_curse'
    ];
    v_pick := v_pool[1 + floor(pg_catalog.random() * array_length(v_pool, 1))::integer];
    v_cnt := case v_pick
      when 'first_ranked' then null
      when 'first_win' then null
      when 'hand_full_house' then 1 + floor(pg_catalog.random() * 3)::integer      -- 1~3
      when 'official_badbeat' then 5 + floor(pg_catalog.random() * 3)::integer     -- 5~7
      when 'seven_two_curse' then 1 + floor(pg_catalog.random() * 2)::integer      -- 1~2
      else null
    end;
  elsif p_persona = 'regular' then
    v_pool := array[
      'first_win',
      'games_20',
      'hand_full_house',
      'official_badbeat',
      'bluff_master',
      'allin_winner_10',
      'ice_heart',
      'seven_two_curse'
    ];
    v_pick := v_pool[1 + floor(pg_catalog.random() * array_length(v_pool, 1))::integer];
    v_cnt := case v_pick
      when 'first_win' then null
      when 'games_20' then 20 + floor(pg_catalog.random() * 29)::integer           -- 20~48판
      when 'hand_full_house' then 2 + floor(pg_catalog.random() * 8)::integer      -- 2~9
      when 'official_badbeat' then 5 + floor(pg_catalog.random() * 9)::integer     -- 5~13
      when 'bluff_master' then 10 + floor(pg_catalog.random() * 7)::integer        -- 10~16
      when 'allin_winner_10' then 10 + floor(pg_catalog.random() * 6)::integer     -- 10~15
      when 'ice_heart' then 1 + floor(pg_catalog.random() * 3)::integer            -- 1~3
      when 'seven_two_curse' then 1 + floor(pg_catalog.random() * 3)::integer      -- 1~3
      else null
    end;
  elsif p_persona = 'tag' then
    v_pool := array[
      'games_20',
      'bluff_master',
      'allin_winner_10',
      'ice_heart',
      'hero_call',
      'hero_fold',
      'table_reaper',
      'hand_quads',
      'river_miracle',
      'official_badbeat'
    ];
    v_pick := v_pool[1 + floor(pg_catalog.random() * array_length(v_pool, 1))::integer];
    v_cnt := case v_pick
      when 'games_20' then 35 + floor(pg_catalog.random() * 61)::integer           -- 35~95판
      when 'bluff_master' then 11 + floor(pg_catalog.random() * 14)::integer       -- 11~24
      when 'allin_winner_10' then 11 + floor(pg_catalog.random() * 12)::integer    -- 11~22
      when 'ice_heart' then 2 + floor(pg_catalog.random() * 5)::integer            -- 2~6
      when 'hero_call' then 5 + floor(pg_catalog.random() * 7)::integer            -- 5~11
      when 'hero_fold' then 5 + floor(pg_catalog.random() * 6)::integer            -- 5~10
      when 'table_reaper' then 1 + floor(pg_catalog.random() * 4)::integer         -- 1~4
      when 'hand_quads' then 3 + floor(pg_catalog.random() * 4)::integer           -- 3~6
      when 'river_miracle' then 5 + floor(pg_catalog.random() * 5)::integer        -- 5~9
      when 'official_badbeat' then 7 + floor(pg_catalog.random() * 12)::integer    -- 7~18
      else null
    end;
  else
    -- shark
    v_pool := array[
      'phoenix',
      'table_reaper',
      'win_streak_3',
      'bluff_master',
      'hero_call',
      'hero_fold',
      'allin_winner_10',
      'river_miracle',
      'hand_quads',
      'royal_blood',
      'games_20'
    ];
    v_pick := v_pool[1 + floor(pg_catalog.random() * array_length(v_pool, 1))::integer];
    v_cnt := case v_pick
      when 'phoenix' then 1 + floor(pg_catalog.random() * 4)::integer              -- 1~4
      when 'table_reaper' then 2 + floor(pg_catalog.random() * 8)::integer         -- 2~9
      when 'win_streak_3' then 3 + floor(pg_catalog.random() * 4)::integer         -- 3~6연승
      when 'bluff_master' then 12 + floor(pg_catalog.random() * 23)::integer       -- 12~34
      when 'hero_call' then 5 + floor(pg_catalog.random() * 10)::integer           -- 5~14
      when 'hero_fold' then 5 + floor(pg_catalog.random() * 9)::integer            -- 5~13
      when 'allin_winner_10' then 14 + floor(pg_catalog.random() * 19)::integer    -- 14~32
      when 'river_miracle' then 5 + floor(pg_catalog.random() * 8)::integer        -- 5~12
      when 'hand_quads' then 3 + floor(pg_catalog.random() * 6)::integer           -- 3~8
      when 'royal_blood' then 1 + floor(pg_catalog.random() * 2)::integer          -- 1~2
      when 'games_20' then 65 + floor(pg_catalog.random() * 116)::integer          -- 65~180판
      else null
    end;
  end if;

  return query select v_pick, v_cnt;
end;
$$;

revoke all on function private.pick_ranked_bot_badge(text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Universal 20s 6-Max Expanding Matchmaking & Ranked AI Backfill RPC
--    - Single 20-second rule across ALL tiers:
--      * 0~8s:   ±100 LP (beginners <3 games prioritize 950~1,050 LP pool)
--      * 8~15s:  ±250 LP
--      * 15~20s: Open LP (all waiting humans)
--      * Early Launch: 6 humans match immediately with 0 AI
--      * >= 20s: Forces full 6-Max launch by backfilling LEAST(v_max_ai, 6 - human_count)
--    - Explicit top-level tunable constants:
--      * v_max_ai integer := 5;
--      * v_bot_lp_cap integer := 1420;
--    - Serialized with pg_advisory_xact_lock -> zero race conditions / duplicate rooms
-- ----------------------------------------------------------------------------

create or replace function public.try_match_ranked_queue()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  -- Tunable production matchmaking constants
  v_max_ai integer := 5;
  v_bot_lp_cap integer := 1420;

  -- Natural 68-nickname pool (Korean + English mix, ZERO Bot/AI/CPU words)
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
  v_lp_window integer;

  v_human_uids uuid[];
  v_human_nicks text[];
  v_human_lps integer[];
  v_human_games integer[];
  v_human_count integer;
  v_ai_needed integer;
  v_all_novice boolean;
  v_human_avg_lp integer;

  v_used_nicks text[];
  v_bot_nick text;
  v_bot_lp integer;
  v_bot_persona text;
  v_bot_style text;
  v_bot_badge record;

  -- Combined 6-seat staging arrays before Fisher-Yates seat shuffle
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

  -- 1. Evict stale ghost entries (> 20s without heartbeat)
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

    -- Determine current expanding LP window from anchor wait elapsed time
    if v_anchor_wait_sec < 8 then
      v_lp_window := 100;
    elsif v_anchor_wait_sec < 15 then
      v_lp_window := 250;
    else
      v_lp_window := null; -- 15s+: LP restriction lifted
    end if;

    -- Collect anchor + compatible waiting humans (up to 6)
    with eligible as (
      select
        q.user_id,
        q.nickname,
        q.lp,
        coalesce(pp.games_played, 0) as games_played,
        q.joined_at,
        case when q.user_id = v_anchor.user_id then 0 else 1 end as is_anchor_ord,
        case
          when v_anchor_is_novice and (coalesce(pp.games_played, 0) < 3 or q.lp between 950 and 1050) then 0
          else 1
        end as novice_pref_ord,
        abs(q.lp - v_anchor.lp) as lp_diff
      from public.ranked_queue q
      left join public.player_profiles pp on pp.user_id = q.user_id
      where q.status = 'waiting'
        and (
          q.user_id = v_anchor.user_id
          or v_lp_window is null
          or abs(q.lp - v_anchor.lp) <= v_lp_window
          or (v_anchor_is_novice and v_anchor_wait_sec < 8 and q.lp between 950 and 1050)
        )
      order by
        is_anchor_ord asc,
        novice_pref_ord asc,
        lp_diff asc,
        q.joined_at asc,
        q.user_id asc
      limit 6
    )
    select
      array_agg(user_id),
      array_agg(nickname),
      array_agg(lp),
      array_agg(games_played)
    into
      v_human_uids,
      v_human_nicks,
      v_human_lps,
      v_human_games
    from eligible;

    v_human_count := coalesce(array_length(v_human_uids, 1), 0);

    -- Check launch condition:
    --   A. Early launch: 6 compatible real humans gathered -> launch immediately (0 AI)
    --   B. 20s forced launch: anchor waited >= 20s -> backfill with ranked AI up to 6-Max
    if v_human_count < 6 then
      if v_anchor_wait_sec < 20 then
        -- Also check if ANY other tighter cluster of 6 humans can launch early right now
        with other_cluster as (
          select
            a.user_id as anchor_uid,
            a.lp as anchor_lp,
            greatest(0, floor(extract(epoch from (now() - a.joined_at)))::integer) as wait_sec,
            coalesce(app.games_played, 0) < 3 as is_novice
          from public.ranked_queue a
          left join public.player_profiles app on app.user_id = a.user_id
          where a.status = 'waiting'
            and a.user_id <> v_anchor.user_id
          order by a.joined_at asc
        ),
        ready_anchor as (
          select oc.anchor_uid, oc.anchor_lp, oc.wait_sec, oc.is_novice
          from other_cluster oc
          where (
            select count(*)
            from public.ranked_queue q2
            where q2.status = 'waiting'
              and (
                q2.user_id = oc.anchor_uid
                or oc.wait_sec >= 15
                or (oc.wait_sec >= 8 and abs(q2.lp - oc.anchor_lp) <= 250)
                or (oc.wait_sec < 8 and (abs(q2.lp - oc.anchor_lp) <= 100 or (oc.is_novice and q2.lp between 950 and 1050)))
              )
          ) >= 6
          limit 1
        )
        select
          array_agg(sel.user_id),
          array_agg(sel.nickname),
          array_agg(sel.lp),
          array_agg(sel.games_played)
        into
          v_human_uids,
          v_human_nicks,
          v_human_lps,
          v_human_games
        from (
          select
            q2.user_id,
            q2.nickname,
            q2.lp,
            coalesce(pp2.games_played, 0) as games_played
          from ready_anchor ra
          join public.ranked_queue q2 on q2.status = 'waiting'
          left join public.player_profiles pp2 on pp2.user_id = q2.user_id
          where q2.user_id = ra.anchor_uid
            or ra.wait_sec >= 15
            or (ra.wait_sec >= 8 and abs(q2.lp - ra.anchor_lp) <= 250)
            or (ra.wait_sec < 8 and (abs(q2.lp - ra.anchor_lp) <= 100 or (ra.is_novice and q2.lp between 950 and 1050)))
          order by
            case when q2.user_id = ra.anchor_uid then 0 else 1 end asc,
            abs(q2.lp - ra.anchor_lp) asc,
            q2.joined_at asc
          limit 6
        ) sel;

        v_human_count := coalesce(array_length(v_human_uids, 1), 0);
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

    -- Build 6-seat staging arrays (humans first, then ranked AI backfill)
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
      -- Pick unique natural nickname (never collides with humans or other bots in this room)
      select candidate
      into v_bot_nick
      from unnest(v_nick_pool) as candidate
      where not (lower(candidate) = any(
        select lower(u) from unnest(v_used_nicks) as u
      ))
      order by gen_random_uuid()
      limit 1;

      if v_bot_nick is null then
        v_bot_nick := 'Player' || (100 + floor(random() * 899)::integer)::text;
      end if;
      v_used_nicks := array_append(v_used_nicks, v_bot_nick);

      -- Virtual LP calibration + 1,420 LP Hard Brake
      if v_all_novice then
        v_bot_lp := 950 + floor(random() * 91)::integer; -- 950..1040
      elsif v_human_avg_lp > 1400 then
        -- High-tier A / Royal rooms: natural 1,380 ~ 1,420 LP spread (K/A blend + Elo brake)
        v_bot_lp := 1380 + floor(random() * greatest(1, (v_bot_lp_cap - 1380 + 1)))::integer;
      else
        -- Standard rooms: human avg ± 80 LP, clamped [850, 1420]
        v_bot_lp := v_human_avg_lp + floor(random() * 161)::integer - 80;
      end if;
      v_bot_lp := least(v_bot_lp_cap, greatest(850, v_bot_lp));

      -- Persona mapping (high-tier avg >= 1400 always deploys Shark skill even under 1,420 LP cap!)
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

    -- Shuffle all 6 seats randomly (seats 0..5)
    select array_agg(s order by gen_random_uuid())
    into v_perm
    from generate_series(1, 6) as s;

    -- Host is ALWAYS a real human participant (NEVER NULL!)
    v_host_uid := v_human_uids[1];

    -- Generate unique 6-character room code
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

    -- Create live 6-Max ranked room immediately in playing state
    -- (Hand #1, Blinds 5/10, BTN=0, SB=1, BB=2, UTG=3, 25s turn timer)
    insert into public.rooms (
      code,
      host_user_id,
      game_mode,
      is_ranked,
      status,
      hand_number,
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

    -- Server-side unbiased 52-card shuffle & strictly unrevealed hole card dealing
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
        v_inserted_uids[v_i], -- NULL for bots -> 100% hidden by Zero-Trust RLS!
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

    -- Mark matched humans in ranked_queue so Realtime + 2s heartbeat notify immediately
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
-- 4. Enhanced Board Texture & Hand Detail Evaluator + 4-Persona AI Brain
--    (Zero-Trust: executes strictly inside SECURITY DEFINER, zero hole leak!)
--    - Supports BOTH Ranked AI (`rookie`/`regular`/`tag`/`shark`) AND
--      Friendly Practice AI (`tight`/`balanced`/`aggressive`)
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
  v_span_count integer := 0;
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

    -- Board suit danger (3+ same suit on board)
    select exists (
      select 1
      from unnest(p_board) as c
      group by right(c, 1)
      having count(*) >= 3
    ) into v_is_flush_board;

    -- Board paired check
    select exists (
      select 1
      from unnest(p_board) as c
      group by private.card_rank_value(c)
      having count(*) >= 2
    ) into v_is_paired_board;

    -- Board max rank
    select coalesce(max(private.card_rank_value(c)), 0)
    into v_board_max
    from unnest(p_board) as c;

    -- Board connectedness (3+ distinct ranks within a 5-rank window -> straight threat)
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

    -- Hero flush draw (flop/turn only, uses at least 1 hole card)
    if v_board_len < 5 then
      select exists (
        select 1
        from unnest(v_all) as c
        group by right(c, 1)
        having count(*) = 4 and right(c, 1) in (v_s1, v_s2)
      ) into v_has_flush_draw;

      -- Hero 4-card straight draw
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
    'high_rank', greatest(v_r1, v_r2)
  );
end;
$$;

revoke all on function private.evaluate_bot_context(text[], text[]) from public, anon, authenticated;

-- Upgrade execute_bot_turn:
--   - Enabled for BOTH friendly online (`is_ranked = false`) AND ranked online (`is_ranked = true`)
--   - Still strictly rejects offline rooms (`game_mode <> 'online'`)
--   - Distinct 4-persona brains: rookie / regular / tag / shark
--   - Marks `all_in_before_river = true` on pre-river all-in runouts for badge integrity
create or replace function public.execute_bot_turn(
  p_room_id uuid,
  p_expected_turn_player_id uuid,
  p_expected_hand_number integer,
  p_expected_street text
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

  -- Idempotent concurrent-call / failover guards
  if v_room.status <> 'playing'
    or v_room.street = 'showdown'
    or v_room.current_turn_seat is null
    or v_room.hand_number <> p_expected_hand_number
    or v_room.street <> p_expected_street then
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

  -- Resolve active persona (ranked bot_persona preferred; friendly bot_style mapped seamlessly)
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

  -- Position relative to BTN (0 = BTN, 5 = CO in 6-Max -> late position)
  v_dist_from_btn := ((v_actor.seat_index - v_room.dealer_seat) + 6) % 6;
  v_is_late_pos := (v_dist_from_btn = 0 or v_dist_from_btn = 5);
  v_was_aggressor := (v_room.last_aggressor_seat = v_actor.seat_index);

  v_raise_cap := case when v_persona = 'shark' then 3 else 2 end;
  v_bot_raise_allowed := v_can_raise and (coalesce(v_room.street_raise_count, 0) < v_raise_cap);
  v_pot_odds := v_call_amt::numeric / greatest(1, v_room.pot + v_call_amt)::numeric;
  v_stack_ratio := v_call_amt::numeric / greatest(1, v_actor.chips)::numeric;

  -- Slight controlled randomization for natural unpredictability
  v_eff := least(0.99, greatest(0.05, v_strength + (random() - 0.5) * 0.08));

  -- ==========================================================================
  -- 4-Persona Decision Engine: rookie / regular / tag / shark
  -- ==========================================================================
  if v_persona = 'rookie' then
    -- 1) ROOKIE (Loose-Passive): wide preflop calls (~45% VPIP), sticky weak pairs/draws,
    --    rare bluffs, straightforward sizing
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
    -- 2) REGULAR (Standard): solid preflop ranges, 55~65% flop C-bet,
    --    occasional strong-draw semi-bluffs, basic position awareness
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
    -- 3) TAG (Tight-Aggressive): position-based 3-bet, strict pot odds & wet-board caution,
    --    crisp thin river value bets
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
          -- Thin value bet on clean river or strong value on wet river
          (v_eff >= 0.63 and not v_is_flush_board)
          or v_eff >= 0.74
          or v_roll < 0.09
        ))
      ) then
        v_action := 'raise';
        if v_room.street = 'preflop' then
          v_target_bet := round((v_bb * (case when v_eff >= 0.84 then 3.0 else 2.5 end)) / 5.0)::integer * 5;
        elsif v_room.street = 'river' and v_eff < 0.76 then
          -- Thin river value sizing (42%~55% pot)
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.42 + random() * 0.13)) / 5.0)::integer * 5);
        else
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.55 + random() * 0.20)) / 5.0)::integer * 5);
        end if;
      else
        v_action := 'check';
      end if;
    else
      -- Facing bet/raise: wet-board discipline & position 3-bet
      if v_bot_raise_allowed and (
        v_eff >= 0.80
        or (v_room.street = 'preflop' and ((v_is_late_pos and v_eff >= 0.70 and v_roll < 0.58) or (v_eff >= 0.78 and v_roll < 0.65)))
        or (v_room.street in ('flop', 'turn') and v_is_strong_draw and v_roll < 0.24 and v_stack_ratio < 0.30)
      ) then
        v_action := 'raise';
        v_target_bet := v_room.current_bet + greatest(v_room.min_raise, round(((v_room.pot * 0.65) + v_to_call) / 5.0)::integer * 5);
      elsif (v_is_flush_board or v_is_connected_board) and not v_is_monster and v_pot_odds > 0.30 and not v_is_strong_draw then
        -- Tight wet-board fold discipline against large bets with vulnerable 1-pair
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
    -- 4) SHARK (Balanced-Aggressive):
    --    * <= 12BB short-stack push-fold preflop strategy
    --    * 3-bet / 4-bet pressure
    --    * Monster check-raise trap OOP
    --    * Polarized river betting (big value + balanced bluff frequency)
    if v_room.street = 'preflop' and v_stack_bb <= 12 then
      -- Short-stack Push/Fold discipline
      if v_eff >= (case when v_is_late_pos then 0.44 else 0.54 end) then
        if v_can_raise then
          v_action := 'raise';
          v_target_bet := v_max_raise_to; -- Clean shove all-in
        else
          v_action := 'call';
        end if;
      elsif v_can_check then
        v_action := 'check';
      else
        v_action := 'fold';
      end if;
    elsif v_can_check then
      -- Check-raise trap with monsters on flop/turn when out of position (~35% check frequency)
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
          -- Polarized river: bet monsters big OR bluff low-showdown air (~18%), check back medium hands!
          v_eff >= 0.78
          or (v_eff < 0.40 and v_roll < 0.18)
        ))
      ) then
        v_action := 'raise';
        if v_room.street = 'preflop' then
          v_target_bet := round((v_bb * (case when v_eff >= 0.82 then 3.0 else 2.5 end)) / 5.0)::integer * 5;
        elsif v_room.street = 'river' then
          -- Polarized river sizing (70% ~ 95% pot)
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.70 + random() * 0.25)) / 5.0)::integer * 5);
        else
          v_target_bet := greatest(v_bb, round((v_room.pot * (0.55 + random() * 0.25)) / 5.0)::integer * 5);
        end if;
      else
        v_action := 'check';
      end if;
    else
      -- Facing bet/raise: 3-bet/4-bet pressure, monster check-raise execution, polarized bluffs
      if v_bot_raise_allowed and (
        (v_is_monster and v_roll < 0.72)
        or (v_room.street = 'preflop' and (
          v_eff >= 0.74
          or (v_is_late_pos and coalesce(v_room.street_raise_count, 0) <= 1 and v_eff >= 0.56 and v_roll < 0.22)
          or (coalesce(v_room.street_raise_count, 0) = 2 and v_eff >= 0.86) -- 4-bet pressure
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

  -- Finalize legal raise bounds & clean all-in commitment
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

  -- Apply chosen action with 100% identical poker betting semantics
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

  -- 1. Check fold-win (<= 1 non-folded contender remaining)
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

  -- 2. Find next pending actor in current street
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

  -- 3. Betting round complete -> all-in runout / river showdown OR advance street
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

revoke all on function public.execute_bot_turn(uuid, uuid, integer, text) from public, anon;
grant execute on function public.execute_bot_turn(uuid, uuid, integer, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Ranked LP Settlement Upgrade:
--    Table-Avg Elo Adjustment (±8 clamp + directional protection ±2)
--    + Beginner 3-Game Shield (`games_played < 3` blocks LP loss -> 0 LP)
--    + 0 LP Floor + 18-Badge Top-Half Flush + Daily Ticket
--    (Zero-Trust server-only; AI bots NEVER written to player_profiles/badges!)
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

  -- Lock all human participant profiles in deterministic order (prevents deadlocks)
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

  -- Snapshot pre-settlement LP of ALL seated participants (real human LP + ranked bot bot_lp)
  -- BEFORE updating any human profile so oppAvgLp is strictly order-independent!
  for v_player in
    select
      p.id,
      p.is_bot,
      p.bot_lp,
      pp.lp as profile_lp
    from public.players p
    left join public.player_profiles pp
      on p.is_bot = false and p.user_id = pp.user_id
    where p.room_id = p_room_id
  loop
    v_seat_lp := case
      when v_player.is_bot then coalesce(v_player.bot_lp, 1000)
      else coalesce(v_player.profile_lp, 1000)
    end;
    v_pre_lps := jsonb_set(v_pre_lps, array[v_player.id::text], to_jsonb(v_seat_lp), true);
    v_total_lp_sum := v_total_lp_sum + v_seat_lp;
  end loop;

  for v_player in
    select
      p.id,
      p.user_id,
      p.is_bot,
      p.bot_lp,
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
    v_lp_before := coalesce((v_pre_lps->>(v_player.id::text))::integer, 1000);

    -- Arithmetic mean LP of the other (N - 1) seats at this table
    if v_total_players > 1 then
      v_opp_avg_lp := (v_total_lp_sum - v_lp_before)::numeric / (v_total_players - 1)::numeric;
    else
      v_opp_avg_lp := v_lp_before::numeric;
    end if;
    v_table_avg_int := floor(v_opp_avg_lp + 0.5)::integer;

    v_base_delta := v_lp_table[least(greatest(v_player.resolved_rank, 1), array_length(v_lp_table, 1))];
    -- floor(x + 0.5) matches JavaScript Math.round(x) identically for positive & negative values
    v_elo_delta := greatest(-8, least(8, floor(((v_opp_avg_lp - v_lp_before::numeric) / 25.0) + 0.5)::integer));

    -- Directional protection clamp: Top-3 >= +2 LP, Bottom-3 <= -2 LP
    if v_player.resolved_rank <= 3 then
      v_adjusted_delta := greatest(2, v_base_delta + v_elo_delta);
    else
      v_adjusted_delta := least(-2, v_base_delta + v_elo_delta);
    end if;

    -- AI bots: NEVER touch player_profiles, user_badges, user_badge_progress, or tickets!
    -- Store display-only ephemeral standings snapshot on this finished room's `players` row only.
    if v_player.is_bot or v_player.user_id is null then
      v_lp_after := greatest(0, v_lp_before + v_adjusted_delta);
      v_lp_delta := v_lp_after - v_lp_before;

      update public.players
      set
        finish_rank = v_player.resolved_rank,
        lp_before = v_lp_before,
        lp_base_delta = v_base_delta,
        lp_elo_delta = v_elo_delta,
        lp_shield_applied = false,
        lp_table_avg = v_table_avg_int,
        lp_delta = v_lp_delta,
        lp_after = v_lp_after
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
    v_pre_games := coalesce(v_profile.games_played, 0);

    -- Beginner 3-Game Shield: during 1st, 2nd, 3rd official ranked matches (`games_played < 3`),
    -- block negative LP deltas cleanly to 0 LP while keeping positive gains intact!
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
    -- Runs normally regardless of whether Beginner Shield triggered
    -- ========================================================================
    v_match_unlocked := '{}'::text[];
    v_hands_played := coalesce((v_stats->>'hands_played')::integer, 0);
    v_preflop_folds := coalesce((v_stats->>'preflop_folds')::integer, 0);
    v_dipped_5bb := coalesce((v_stats->>'dipped_below_5bb')::boolean, false);
    v_bust_kills := coalesce((v_stats->>'bust_kills')::integer, 0);

    -- [Unconditional 1/6] first_ranked
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', least(v_next_games, 1), 1, 1, false);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;

    -- [Top-Rank 1/5] first_win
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

    -- [Top-Half Skill 1/7] bluff_master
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

    -- [Top-Rank 2/5] ice_heart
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

    -- [Top-Half Skill 3/7] table_reaper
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

    -- [Top-Rank 3/5] phoenix
    if v_player.resolved_rank = 1 and v_dipped_5bb then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'phoenix', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'phoenix'); end if;
    end if;

    -- [Top-Rank 4/5] win_streak_3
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
      lp_table_avg = v_table_avg_int,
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
-- 6. Ranked Zero-Human Auto-Finish Guard (Prevents Infinite Bot-Only Ranked Games)
--    - Triggered inside `check_and_finalize_forfeit_victory` & `settle_online_hand`
--    - When a ranked room with AI backfill has 0 surviving non-left humans left:
--      * Case A: All surviving humans busted -> rank surviving bots 1..K by chips DESC,
--                finish cleanly with `finish_reason = 'normal'` (Zero AI exposure!),
--                and immediately execute `settle_ranked_room_lp(p_room_id)`.
--      * Case B: All remaining living humans explicitly left (`has_left = true`) ->
--                place bots ahead of abandoned humans, finish cleanly, settle LP & unlock queue!
-- ----------------------------------------------------------------------------

create or replace function public.check_and_finalize_ranked_zero_human_end(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.rooms%rowtype;
  v_has_bots boolean := false;
  v_surviving_humans integer := 0;
  v_present_surviving_humans integer := 0;
  v_surviving_bots integer := 0;
  v_runner record;
  v_rank integer;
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

  select exists (
    select 1
    from public.players
    where room_id = p_room_id
      and is_bot = true
  ) into v_has_bots;

  if not v_has_bots then
    return jsonb_build_object('finished', false, 'reason', 'NO_BOTS_IN_RANKED_ROOM');
  end if;

  select
    count(*) filter (
      where is_bot = false
        and is_eliminated = false
        and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
    ),
    count(*) filter (
      where is_bot = false
        and has_left = false
        and is_eliminated = false
        and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
    ),
    count(*) filter (
      where is_bot = true
        and is_eliminated = false
        and (chips > 0 or total_hand_bet > 0 or is_all_in = true)
    )
  into
    v_surviving_humans,
    v_present_surviving_humans,
    v_surviving_bots
  from public.players
  where room_id = p_room_id;

  -- Case A: Every human player busted out while 2+ bots still hold chips -> finalize immediately
  if v_surviving_humans = 0 and v_surviving_bots >= 2 then
    update public.players
    set
      chips = chips + total_hand_bet,
      current_bet = 0,
      total_hand_bet = 0
    where room_id = p_room_id
      and is_eliminated = false;

    v_rank := 1;
    for v_runner in
      select id
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and finish_rank is null
      order by chips desc, hand_start_chips desc, seat_index asc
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

    update public.rooms
    set
      status = 'finished',
      street = 'showdown',
      pot = 0,
      current_bet = 0,
      current_turn_seat = null,
      turn_deadline_at = null,
      finish_reason = 'normal',
      last_action_text = '공식 랭크전이 종료되었습니다.',
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    perform public.settle_ranked_room_lp(p_room_id);

    return jsonb_build_object(
      'finished', true,
      'finish_reason', 'normal'
    );
  end if;

  -- Case B: All remaining living humans explicitly left (`has_left = true`) while bots remain ->
  --         finish ranked room cleanly so leaving players receive proper loss LP & aren't locked forever
  if v_surviving_humans > 0 and v_present_surviving_humans = 0 and v_surviving_bots >= 1 then
    update public.players
    set
      chips = chips + total_hand_bet,
      current_bet = 0,
      total_hand_bet = 0
    where room_id = p_room_id
      and is_eliminated = false;

    -- Rank active bots above abandoned humans, then by chips DESC
    v_rank := 1;
    for v_runner in
      select id
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and finish_rank is null
      order by
        case when has_left then 1 else 0 end asc,
        chips desc,
        hand_start_chips desc,
        seat_index asc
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

    update public.rooms
    set
      status = 'finished',
      street = 'showdown',
      pot = 0,
      current_bet = 0,
      current_turn_seat = null,
      turn_deadline_at = null,
      finish_reason = 'forfeit_leave',
      last_action_text = '공식 랭크전이 종료되었습니다.',
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    perform public.settle_ranked_room_lp(p_room_id);

    return jsonb_build_object(
      'finished', true,
      'finish_reason', 'forfeit_leave'
    );
  end if;

  return jsonb_build_object('finished', false, 'reason', 'HUMANS_STILL_PLAYING');
end;
$$;

revoke all on function public.check_and_finalize_ranked_zero_human_end(uuid) from public, anon, authenticated;
grant execute on function public.check_and_finalize_ranked_zero_human_end(uuid) to service_role;

-- Wire `check_and_finalize_ranked_zero_human_end` into `check_and_finalize_forfeit_victory`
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

  -- Check zero-human end conditions for both friendly bot rooms & ranked AI-backfilled rooms
  if v_room.is_ranked = false then
    v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
    if coalesce((v_bot_end->>'finished')::boolean, false) then
      return v_bot_end;
    end if;
  else
    v_bot_end := public.check_and_finalize_ranked_zero_human_end(p_room_id);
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
      and is_eliminated = false;

    v_rank := 1;
    for v_runner in
      select id
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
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

revoke all on function public.check_and_finalize_forfeit_victory(uuid) from public, anon;
grant execute on function public.check_and_finalize_forfeit_victory(uuid) to authenticated, service_role;
