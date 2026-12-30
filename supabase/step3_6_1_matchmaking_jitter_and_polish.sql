-- ============================================================================
-- Step 3-6.1 Polish Patch:
--   1) Ranked Matchmaking Backfill Random Jitter (15 ~ 23 seconds, zero schema change)
--      * Deterministic per waiting anchor via `15 + (abs(hashtext(...)::bigint) % 9)`
--        so concurrent client heartbeats share the exact same target second
--        (zero Race Condition, varied launch times like 0:16, 0:18, 0:21 per match!)
--      * Expanding human windows:
--        - 0 ~ 8s:              ±100 LP (beginners < 3 games prefer 950~1,050 LP)
--        - 8 ~ 14s:             ±250 LP
--        - 14s ~ v_backfill_sec: Open LP (all waiting humans join)
--        - Early launch:        6 compatible humans launch immediately (0 AI)
--        - >= v_backfill_sec:   Backfill LEAST(v_max_ai, 6 - human_count) ranked AI
--   2) Explicit Random Seat Shuffle (`ORDER BY random()`) across seats 0..5
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- (`settle-hand` Edge Function 재배포 불필요)
-- ============================================================================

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
  v_backfill_sec integer;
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

  -- Combined 6-seat staging arrays before random seat shuffle (0..5)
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

  -- 1. Evict stale ghost entries (> 20s without heartbeat; active clients ping every 2s)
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

    -- Per-session deterministic random jitter in [15, 23] seconds (no extra column needed!)
    -- Cast hashtext() to bigint before abs() to avoid INT_MIN overflow edge case.
    v_backfill_sec := 15 + (
      abs(
        pg_catalog.hashtext(
          v_anchor.user_id::text || ':' || to_char(v_anchor.joined_at, 'YYYYMMDDHH24MISSMS')
        )::bigint
      ) % 9
    )::integer;

    -- Expanding real-human LP windows:
    --   0 ~ 8s:              ±100 LP (beginners <3 games prioritize 950~1,050 LP)
    --   8 ~ 14s:             ±250 LP
    --   14s ~ v_backfill_sec: Open LP (all waiting humans eligible)
    if v_anchor_wait_sec < 8 then
      v_lp_window := 100;
    elsif v_anchor_wait_sec < 14 then
      v_lp_window := 250;
    else
      v_lp_window := null;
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
    --   B. Jittered backfill launch: anchor reached v_backfill_sec (15~23s) -> backfill to 6-Max
    if v_human_count < 6 then
      if v_anchor_wait_sec < v_backfill_sec then
        -- Check if ANY other tighter cluster of 6 humans can launch early right now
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
                or oc.wait_sec >= 14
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
            or ra.wait_sec >= 14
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

    -- Build 6-seat staging arrays (humans + ranked AI backfill)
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
      order by pg_catalog.random()
      limit 1;

      if v_bot_nick is null then
        v_bot_nick := 'Player' || (100 + floor(random() * 899)::integer)::text;
      end if;
      v_used_nicks := array_append(v_used_nicks, v_bot_nick);

      -- Virtual LP calibration + 1,420 LP Hard Brake
      if v_all_novice then
        v_bot_lp := 950 + floor(random() * 91)::integer; -- 950..1040
      elsif v_human_avg_lp > 1400 then
        v_bot_lp := 1380 + floor(random() * greatest(1, (v_bot_lp_cap - 1380 + 1)))::integer;
      else
        v_bot_lp := v_human_avg_lp + floor(random() * 161)::integer - 80;
      end if;
      v_bot_lp := least(v_bot_lp_cap, greatest(850, v_bot_lp));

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

    -- Explicit random seat shuffle across seats 0..5 (`ORDER BY random()`)
    -- Guarantees humans and ranked AI are never seated in fixed order!
    select array_agg(s order by pg_catalog.random())
    into v_perm
    from generate_series(1, 6) as s;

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
        v_inserted_uids[v_i],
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
