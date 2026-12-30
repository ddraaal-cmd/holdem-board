-- ============================================================================
-- Step 3-10.2: Ranked Matchmaking Rematch Split & Anti-Cancellation Hardening
--
-- Root Causes Fixed:
--   1. Head-of-Line Anchor Blocking: `try_match_ranked_queue()` previously only
--      evaluated AI backfill launch for the single oldest `joined_at` anchor.
--      When 2 recent opponents queued together and Account A had a longer random
--      backfill jitter (e.g., 23s) than Account B (e.g., 15s), B was blocked
--      behind A even after B's own backfill timer elapsed.
--      -> Now scans ALL waiting players independently in `joined_at ASC` order:
--         recent opponents are ONLY skipped from joining the same pod and left
--         safely in `ranked_queue` (`status = 'waiting'`), so A and B each
--         launch into their own separate AI-backfilled rooms!
--   2. Ghost Eviction Window Too Short (`20s` < `23s` Max Backfill Jitter):
--      Background-tab `setInterval` throttling could exceed 20s before a player's
--      21~23s backfill timer fired, causing the other account's heartbeat to
--      delete the waiting row and trigger `not_in_queue` cancellation.
--      -> Raised ghost eviction threshold to `45 seconds` (always safely above
--         the 23s max backfill window while still cleaning abandoned tabs).
--   3. `heartbeat_ranked_queue()` & `get_my_ranked_queue_status()`:
--      - `heartbeat_ranked_queue()` now checks `get_my_active_ranked_room()` and
--        early-forfeit cooldown BEFORE ever returning `not_in_queue`, ensuring a
--        matched user is NEVER mistakenly cancelled.
--      - Adds read-only `get_my_ranked_queue_status()` so page reloads / tab
--        restores rehydrate an active waiting queue cleanly instead of silently
--        dropping back to the lobby.
--
-- Security & Isolation:
--   - Preserves `ranked_queue` Zero-Trust RLS (ZERO direct client writes).
--   - Preserves early-forfeit cooldown (`FORFEIT_COOLDOWN`) & active ranked room
--     lock (`ACTIVE_RANKED_ROOM`).
--   - Preserves Step 3-6.1 15~23s jitter, 1,420 LP bot cap & random seat shuffle.
--   - `settle-hand` Edge Function unchanged (redeployment NOT required).
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Upgrade `public.try_match_ranked_queue()`
--    - 45s ghost eviction window (> 23s max backfill)
--    - Per-anchor independent launch scan (zero head-of-line blocking!)
--    - Recent opponents (within 10m) are strictly skipped from the same room
--      and NEVER rejected/deleted -> each launches in their own separate room!
-- ----------------------------------------------------------------------------

create or replace function public.try_match_ranked_queue()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max_ai integer := 5;
  v_bot_lp_cap integer := 1420;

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
  v_found_launchable boolean;

  v_anchor record;
  v_anchor_wait_sec integer;
  v_anchor_is_novice boolean;
  v_backfill_sec integer;
  v_lp_window integer;

  v_cand record;
  v_has_recent_rematch boolean;

  v_pod_uids uuid[];
  v_pod_nicks text[];
  v_pod_lps integer[];
  v_pod_games integer[];
  v_pod_count integer;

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

  -- 1. Evict truly abandoned ghost entries (> 45s without heartbeat; safely exceeds 23s max backfill
  --    so background browser tab throttling NEVER cancels an active waiting player!)
  delete from public.ranked_queue
  where status = 'waiting'
    and last_seen_at < now() - interval '45 seconds';

  -- 2. Defense-in-depth: remove waiting entries already bound to an active unfinished ranked room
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
        and p.is_forfeited = false
        and p.finish_rank is null
        and (
          r.status = 'waiting'
          or p.chips > 0
          or p.total_hand_bet > 0
          or p.is_all_in = true
        )
    );

  -- 3. Iteratively launch ALL eligible 6-Max rooms (bounded to 10 rooms per call).
  --    Scans waiting players in `joined_at ASC` order so if Player A is still waiting
  --    for their backfill timer while Player B (a recent opponent) has already reached
  --    B's own backfill timer (or formed a 6-human pod), B launches immediately into
  --    a separate room without blocking or cancelling A!
  while v_loop_guard < 10 loop
    v_loop_guard := v_loop_guard + 1;
    v_found_launchable := false;
    v_human_uids := null;
    v_human_nicks := null;
    v_human_lps := null;
    v_human_games := null;
    v_human_count := 0;

    for v_anchor in
      select
        q.user_id,
        q.nickname,
        q.lp,
        q.joined_at,
        coalesce(pp.games_played, 0) as games_played
      from public.ranked_queue q
      left join public.player_profiles pp on pp.user_id = q.user_id
      where q.status = 'waiting'
      order by q.joined_at asc, q.user_id asc
    loop
      v_anchor_wait_sec := greatest(0, floor(extract(epoch from (now() - v_anchor.joined_at)))::integer);
      v_anchor_is_novice := (v_anchor.games_played < 3);

      -- Per-session deterministic random jitter in [15, 23] seconds
      v_backfill_sec := 15 + (
        abs(
          pg_catalog.hashtext(
            v_anchor.user_id::text || ':' || to_char(v_anchor.joined_at, 'YYYYMMDDHH24MISSMS')
          )::bigint
        ) % 9
      )::integer;

      if v_anchor_wait_sec < 8 then
        v_lp_window := 100;
      elsif v_anchor_wait_sec < 14 then
        v_lp_window := 250;
      else
        v_lp_window := null;
      end if;

      -- Build pairwise non-rematch compatible pod around `v_anchor` (up to 6 humans).
      -- Recent opponents (within 10 minutes) are simply skipped for THIS room and stay
      -- untouched in `ranked_queue` so they launch cleanly in their own separate room!
      v_pod_uids := array[v_anchor.user_id];
      v_pod_nicks := array[v_anchor.nickname];
      v_pod_lps := array[v_anchor.lp];
      v_pod_games := array[v_anchor.games_played];

      for v_cand in
        select
          q.user_id,
          q.nickname,
          q.lp,
          coalesce(pp.games_played, 0) as games_played
        from public.ranked_queue q
        left join public.player_profiles pp on pp.user_id = q.user_id
        where q.status = 'waiting'
          and q.user_id <> v_anchor.user_id
          and (
            v_lp_window is null
            or abs(q.lp - v_anchor.lp) <= v_lp_window
            or (v_anchor_is_novice and v_anchor_wait_sec < 8 and q.lp between 950 and 1050)
          )
        order by
          case
            when v_anchor_is_novice and (coalesce(pp.games_played, 0) < 3 or q.lp between 950 and 1050) then 0
            else 1
          end asc,
          abs(q.lp - v_anchor.lp) asc,
          q.joined_at asc,
          q.user_id asc
      loop
        exit when array_length(v_pod_uids, 1) >= 6;

        select exists (
          select 1
          from unnest(v_pod_uids) as existing_uid
          where private.had_recent_ranked_match_together(existing_uid, v_cand.user_id)
        ) into v_has_recent_rematch;

        if not v_has_recent_rematch then
          v_pod_uids := array_append(v_pod_uids, v_cand.user_id);
          v_pod_nicks := array_append(v_pod_nicks, v_cand.nickname);
          v_pod_lps := array_append(v_pod_lps, v_cand.lp);
          v_pod_games := array_append(v_pod_games, v_cand.games_played);
        end if;
      end loop;

      v_pod_count := coalesce(array_length(v_pod_uids, 1), 0);

      -- Launch if EITHER:
      --   A) 6 pairwise-clean real humans gathered (immediate launch, 0 AI), OR
      --   B) This anchor reached its own jittered backfill timer (15~23s) -> launch with AI backfill!
      if v_pod_count >= 6 or v_anchor_wait_sec >= v_backfill_sec then
        v_human_uids := v_pod_uids;
        v_human_nicks := v_pod_nicks;
        v_human_lps := v_pod_lps;
        v_human_games := v_pod_games;
        v_human_count := v_pod_count;
        v_found_launchable := true;
        exit;
      end if;
    end loop;

    exit when not v_found_launchable or v_human_count < 1;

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

      if v_all_novice then
        v_bot_lp := 950 + floor(random() * 91)::integer;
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
    select array_agg(s order by pg_catalog.random())
    into v_perm
    from generate_series(1, 6) as s;

    v_host_uid := v_human_uids[1];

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
      valid_hand_count,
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
      0,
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

    -- Mark ONLY the players placed into this room as matched; all other waiting players
    -- (including skipped recent opponents) remain `status = 'waiting'` for their own room!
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
-- 2. Upgrade `public.heartbeat_ranked_queue()`
--    - Refreshes caller's `last_seen_at` FIRST before running matcher.
--    - Before ever returning `not_in_queue`, checks `get_my_active_ranked_room()`
--      (returns `matched` if a room was created!) and `ranked_cooldown_until`
--      (returns explicit `FORFEIT_COOLDOWN` if restricted).
-- ----------------------------------------------------------------------------

create or replace function public.heartbeat_ranked_queue()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_my_row public.ranked_queue%rowtype;
  v_room public.rooms%rowtype;
  v_active jsonb;
  v_cooldown_until timestamptz := null;
  v_active_count integer := 0;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('holdem_ranked_queue_match'));

  -- Refresh caller's heartbeat BEFORE eviction/matching
  update public.ranked_queue
  set last_seen_at = now()
  where user_id = v_uid
    and status = 'waiting';

  perform public.try_match_ranked_queue();

  select * into v_my_row
  from public.ranked_queue
  where user_id = v_uid;

  select count(*)
  into v_active_count
  from public.ranked_queue
  where status = 'waiting';

  if v_my_row.user_id is not null and v_my_row.status = 'matched' and v_my_row.matched_room_id is not null then
    select * into v_room
    from public.rooms
    where id = v_my_row.matched_room_id;

    if found and v_room.status in ('waiting', 'playing') then
      return jsonb_build_object(
        'status', 'matched',
        'active_count', v_active_count,
        'matched_room_id', v_room.id,
        'matched_room_code', v_room.code,
        'wait_seconds', greatest(0, floor(extract(epoch from (now() - v_my_row.joined_at)))::integer)
      );
    end if;
  end if;

  if v_my_row.user_id is not null and v_my_row.status = 'waiting' then
    return jsonb_build_object(
      'status', 'waiting',
      'active_count', v_active_count,
      'matched_room_id', null,
      'matched_room_code', null,
      'wait_seconds', greatest(0, floor(extract(epoch from (now() - v_my_row.joined_at)))::integer)
    );
  end if;

  -- Safety check before returning `not_in_queue`:
  -- 1) If caller already has an active ranked room, guide directly into it!
  v_active := public.get_my_active_ranked_room();
  if coalesce((v_active->>'has_active_room')::boolean, false) then
    return jsonb_build_object(
      'status', 'matched',
      'active_count', v_active_count,
      'matched_room_id', v_active->>'room_id',
      'matched_room_code', v_active->>'room_code',
      'wait_seconds', 0
    );
  end if;

  -- 2) If caller is under an active early-forfeit cooldown, report it explicitly
  select pp.ranked_cooldown_until
  into v_cooldown_until
  from public.player_profiles pp
  where pp.user_id = v_uid;

  if v_cooldown_until is not null and v_cooldown_until > now() then
    return jsonb_build_object(
      'status', 'FORFEIT_COOLDOWN',
      'error', 'FORFEIT_COOLDOWN',
      'cooldown_until', v_cooldown_until,
      'active_count', v_active_count,
      'matched_room_id', null,
      'matched_room_code', null,
      'wait_seconds', 0
    );
  end if;

  return jsonb_build_object(
    'status', 'not_in_queue',
    'active_count', v_active_count,
    'matched_room_id', null,
    'matched_room_code', null,
    'wait_seconds', 0
  );
end;
$$;

revoke all on function public.heartbeat_ranked_queue() from public, anon, authenticated;
grant execute on function public.heartbeat_ranked_queue() to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Read-Only Queue Status Helper: `public.get_my_ranked_queue_status()`
--    Allows client bootstrap / page reload / tab restore to seamlessly resume
--    an in-flight ranked matchmaking session without side effects!
-- ----------------------------------------------------------------------------

create or replace function public.get_my_ranked_queue_status()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.ranked_queue%rowtype;
  v_room public.rooms%rowtype;
  v_active_count integer := 0;
  v_now timestamptz := pg_catalog.now();
begin
  if v_uid is null then
    return jsonb_build_object(
      'status', 'not_in_queue',
      'active_count', 0,
      'matched_room_id', null,
      'matched_room_code', null,
      'wait_seconds', 0
    );
  end if;

  select * into v_row
  from public.ranked_queue
  where user_id = v_uid;

  if not found then
    return jsonb_build_object(
      'status', 'not_in_queue',
      'active_count', 0,
      'matched_room_id', null,
      'matched_room_code', null,
      'wait_seconds', 0
    );
  end if;

  select count(*)
  into v_active_count
  from public.ranked_queue
  where status = 'waiting'
    and last_seen_at >= v_now - interval '45 seconds';

  if v_row.status = 'matched' and v_row.matched_room_id is not null then
    select * into v_room
    from public.rooms
    where id = v_row.matched_room_id;

    if found and v_room.status in ('waiting', 'playing') then
      return jsonb_build_object(
        'status', 'matched',
        'active_count', v_active_count,
        'matched_room_id', v_room.id,
        'matched_room_code', v_room.code,
        'wait_seconds', greatest(0, floor(extract(epoch from (v_now - v_row.joined_at)))::integer)
      );
    end if;
  end if;

  if v_row.status = 'waiting' and v_row.last_seen_at >= v_now - interval '45 seconds' then
    return jsonb_build_object(
      'status', 'waiting',
      'active_count', v_active_count,
      'matched_room_id', null,
      'matched_room_code', null,
      'wait_seconds', greatest(0, floor(extract(epoch from (v_now - v_row.joined_at)))::integer)
    );
  end if;

  return jsonb_build_object(
    'status', 'not_in_queue',
    'active_count', v_active_count,
    'matched_room_id', null,
    'matched_room_code', null,
    'wait_seconds', 0
  );
end;
$$;

revoke all on function public.get_my_ranked_queue_status() from public, anon, authenticated;
grant execute on function public.get_my_ranked_queue_status() to authenticated;
