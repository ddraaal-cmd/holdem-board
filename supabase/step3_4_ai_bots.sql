-- ============================================================================
-- Step 3-4: Private Friendly Practice Room AI Bots (is_ranked = false ONLY)
--   1) players.is_bot / bot_style + nullable user_id + partial unique index
--   2) player_hole_cards keyed by player_id (Zero-Trust RLS hides bot cards!)
--   3) rooms.street_raise_count + finish_reason ('humans_eliminated','humans_left')
--   4) Waiting-room RPCs: add_bot_to_room / remove_bot_from_room (host + friendly ONLY)
--   5) Server-side Poker Heuristic & execute_bot_turn RPC (FOR UPDATE idempotent)
--   6) Zero-Human Auto-Finish Guard (Case A all humans left / Case B all humans busted)
--   7) Full sync of deal_online_hand, reveal_showdown_cards, settle_online_hand,
--      try_match_ranked_queue, check_and_finalize_forfeit_victory, handle_turn_timeout,
--      toggle_sit_out, auto_start_next_hand, leave_online_room, commit_game_state
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (Step 3-4 닉네임 정책 패치 이후 실행; 중복 실행해도 안전합니다.)
-- (오프라인 모드, 공식 랭크전, player_profiles / ranked_queue / settle_online_hand /
--  settle_ranked_room_lp Zero-Trust 보안 잠금은 100% 그대로 유지됩니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions: public.players, public.rooms, public.player_hole_cards
-- ----------------------------------------------------------------------------

-- 1A. public.players: is_bot, bot_style, nullable user_id + partial unique index
alter table public.players
  add column if not exists is_bot boolean not null default false;

alter table public.players
  add column if not exists bot_style text null;

alter table public.players
  drop constraint if exists players_bot_style_check;

alter table public.players
  add constraint players_bot_style_check
  check (bot_style is null or bot_style in ('tight', 'balanced', 'aggressive'));

alter table public.players
  alter column user_id drop not null;

-- Drop any full unique constraint on (room_id, user_id) and replace with partial unique index
do $$
declare
  v_con record;
begin
  for v_con in
    select conname
    from pg_constraint
    where conrelid = 'public.players'::regclass
      and contype = 'u'
      and pg_get_constraintdef(oid) ~* '\(room_id,\s*user_id\)'
  loop
    execute format('alter table public.players drop constraint if exists %I;', v_con.conname);
  end loop;
end $$;

create unique index if not exists idx_players_room_user_unique
  on public.players (room_id, user_id)
  where user_id is not null;

alter table public.players
  drop constraint if exists players_bot_user_id_check;

alter table public.players
  add constraint players_bot_user_id_check
  check (
    (is_bot = true and user_id is null)
    or (is_bot = false and user_id is not null)
  );

-- 1B. public.rooms: street_raise_count (bot anti-infinite-reraise) & extended finish_reason
alter table public.rooms
  add column if not exists street_raise_count integer not null default 0
  check (street_raise_count >= 0);

do $$
declare
  v_con record;
begin
  for v_con in
    select conname
    from pg_constraint
    where conrelid = 'public.rooms'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%finish_reason%'
  loop
    execute format('alter table public.rooms drop constraint if exists %I;', v_con.conname);
  end loop;
end $$;

alter table public.rooms
  add constraint rooms_finish_reason_check
  check (
    finish_reason is null
    or finish_reason in (
      'normal',
      'forfeit_leave',
      'forfeit_afk',
      'all_inactive',
      'humans_eliminated',
      'humans_left'
    )
  );

-- 1C. public.player_hole_cards: migrate primary key from user_id to player_id
alter table public.player_hole_cards
  add column if not exists player_id uuid null references public.players(id) on delete cascade;

update public.player_hole_cards hc
set player_id = p.id
from public.players p
where p.room_id = hc.room_id
  and p.user_id is not null
  and p.user_id = hc.user_id
  and hc.player_id is null;

delete from public.player_hole_cards
where player_id is null;

alter table public.player_hole_cards
  alter column player_id set not null;

do $$
declare
  v_pk_name text;
  v_pk_def text;
begin
  select conname, pg_get_constraintdef(oid)
  into v_pk_name, v_pk_def
  from pg_constraint
  where conrelid = 'public.player_hole_cards'::regclass
    and contype = 'p'
  limit 1;

  if v_pk_name is not null and v_pk_def not ilike '%player_id%' then
    execute format('alter table public.player_hole_cards drop constraint %I;', v_pk_name);
    alter table public.player_hole_cards
      add primary key (room_id, hand_number, player_id);
  elsif v_pk_name is null then
    alter table public.player_hole_cards
      add primary key (room_id, hand_number, player_id);
  end if;
end $$;

-- Drop NOT NULL on user_id strictly AFTER swapping the primary key to (room_id, hand_number, player_id)
alter table public.player_hole_cards
  alter column user_id drop not null;

create index if not exists idx_player_hole_cards_player
  on public.player_hole_cards(room_id, hand_number, player_id);

-- Zero-Trust RLS on public.player_hole_cards:
-- Bot rows have user_id IS NULL, so clients can NEVER read unrevealed bot hole cards!
alter table public.player_hole_cards enable row level security;
revoke all on table public.player_hole_cards from public, anon, authenticated;
grant select on table public.player_hole_cards to authenticated;
grant select, insert, update, delete on table public.player_hole_cards to service_role;

drop policy if exists "Players can view own or revealed hole cards" on public.player_hole_cards;
create policy "Players can view own or revealed hole cards"
  on public.player_hole_cards
  for select
  to authenticated
  using (
    (
      (user_id is not null and (select auth.uid()) = user_id)
      or is_revealed = true
    )
    and private.is_room_member(room_id)
  );

-- ----------------------------------------------------------------------------
-- 2. Update Dealing, Showdown Reveal & Ranked Matchmaking for player_id
-- ----------------------------------------------------------------------------

create or replace function public.deal_online_hand(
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
  v_deck text[];
  v_remaining text[];
  v_pos integer := 1;
  v_player record;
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

  if exists (
    select 1
    from public.hand_decks
    where room_id = p_room_id
      and hand_number = v_room.hand_number
  ) then
    return false;
  end if;

  select array_agg(r || s order by gen_random_uuid())
  into v_deck
  from unnest(array['2','3','4','5','6','7','8','9','T','J','Q','K','A']) as r
  cross join unnest(array['s','h','d','c']) as s;

  for v_player in
    select id as player_id, user_id
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and (chips > 0 or is_all_in = true or hand_start_chips > 0)
    order by seat_index asc
  loop
    insert into public.player_hole_cards (
      room_id,
      hand_number,
      player_id,
      user_id,
      cards,
      is_revealed
    )
    values (
      p_room_id,
      v_room.hand_number,
      v_player.player_id,
      v_player.user_id,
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
    p_room_id,
    v_room.hand_number,
    v_remaining
  );

  update public.rooms
  set
    community_cards = '{}'::text[],
    updated_at = now()
  where id = p_room_id;

  return true;
end;
$$;

revoke all on function public.deal_online_hand(uuid) from public, anon;
grant execute on function public.deal_online_hand(uuid) to authenticated;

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

  -- Reveal surviving non-folded contenders (humans & bots alike); folded cards stay hidden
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

  if v_updated_count > 0 then
    update public.rooms
    set updated_at = now()
    where id = p_room_id;
  end if;

  return v_updated_count > 0;
end;
$$;

revoke all on function public.reveal_showdown_cards(uuid) from public, anon;
grant execute on function public.reveal_showdown_cards(uuid) to authenticated;

-- Keep Step 3-2 try_match_ranked_queue compatible with player_hole_cards.player_id PK
create or replace function public.try_match_ranked_queue()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_waiting_count integer;
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code text;
  v_attempt integer;
  v_i integer;
  v_room_id uuid;
  v_selected_uids uuid[];
  v_selected_nicks text[];
  v_selected_pids uuid[] := '{}'::uuid[];
  v_inserted_pid uuid;
  v_host_uid uuid;
  v_deck text[];
  v_pos integer := 1;
  v_remaining text[];
  v_seat integer;
  v_seat_uid uuid;
  v_seat_nick text;
  v_chips integer;
  v_bet integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('holdem_ranked_queue_match'));

  delete from public.ranked_queue
  where status = 'waiting'
    and last_seen_at < now() - interval '20 seconds';

  delete from public.ranked_queue q
  where q.status = 'waiting'
    and exists (
      select 1
      from public.players p
      join public.rooms r on r.id = p.room_id
      where p.user_id = q.user_id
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

  select count(*)
  into v_waiting_count
  from public.ranked_queue
  where status = 'waiting';

  if v_waiting_count < 6 then
    return jsonb_build_object(
      'matched', false,
      'waiting_count', v_waiting_count
    );
  end if;

  with oldest as (
    select user_id, nickname
    from public.ranked_queue
    where status = 'waiting'
    order by joined_at asc, user_id asc
    limit 6
  ),
  shuffled as (
    select user_id, nickname
    from oldest
    order by gen_random_uuid()
  )
  select
    array_agg(user_id),
    array_agg(nickname)
  into
    v_selected_uids,
    v_selected_nicks
  from shuffled;

  if coalesce(array_length(v_selected_uids, 1), 0) <> 6 then
    return jsonb_build_object(
      'matched', false,
      'waiting_count', coalesce(array_length(v_selected_uids, 1), 0)
    );
  end if;

  v_host_uid := v_selected_uids[1];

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
    '6인 랭크 매칭 성사 · 핸드 #1 시작 (블라인드 5/10)',
    '{}'::text[],
    25,
    now() + interval '25 seconds',
    0,
    null,
    0,
    1
  )
  returning id into v_room_id;

  for v_i in 1..6 loop
    v_seat := v_i - 1;
    v_seat_uid := v_selected_uids[v_i];
    v_seat_nick := v_selected_nicks[v_i];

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
      bot_style
    )
    values (
      v_room_id,
      v_seat_uid,
      v_seat_nick,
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
      false,
      null
    )
    returning id into v_inserted_pid;

    v_selected_pids := array_append(v_selected_pids, v_inserted_pid);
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
      v_selected_pids[v_i],
      v_selected_uids[v_i],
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
  where user_id = any(v_selected_uids);

  return jsonb_build_object(
    'matched', true,
    'room_id', v_room_id,
    'room_code', v_code,
    'player_count', 6
  );
end;
$$;

revoke all on function public.try_match_ranked_queue() from public, anon, authenticated;
grant execute on function public.try_match_ranked_queue() to service_role;

-- ----------------------------------------------------------------------------
-- 3. Waiting Room Bot Invite & Removal RPCs (Host + Online Friendly ONLY!)
-- ----------------------------------------------------------------------------

create or replace function public.add_bot_to_room(
  p_room_id uuid
)
returns public.players
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_seat integer;
  v_preset_names text[] := array['봇 알파', '봇 베타', '봇 감마', '봇 델타', '봇 엡실론', '봇 제타'];
  v_styles text[] := array['tight', 'balanced', 'aggressive'];
  v_candidate text;
  v_bot_nick text := null;
  v_bot_style text;
  v_player public.players%rowtype;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  -- Strictly private online friendly practice rooms ONLY (rejects ranked & offline!)
  if v_room.game_mode <> 'online' or v_room.is_ranked = true then
    raise exception 'BOTS_NOT_ALLOWED';
  end if;

  if v_room.host_user_id <> v_uid then
    raise exception 'HOST_ONLY';
  end if;

  if v_room.status <> 'waiting' then
    raise exception 'ROOM_ALREADY_STARTED';
  end if;

  -- 6-Max cap (seats 0..5)
  select s.seat into v_seat
  from generate_series(0, 5) as s(seat)
  where not exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.seat_index = s.seat
  )
  order by s.seat asc
  limit 1;

  if v_seat is null then
    raise exception 'ROOM_FULL';
  end if;

  -- Pick non-colliding preset bot nickname inside this room
  foreach v_candidate in array v_preset_names
  loop
    if not exists (
      select 1
      from public.players p
      where p.room_id = p_room_id
        and p.nickname = v_candidate
    ) then
      v_bot_nick := v_candidate;
      exit;
    end if;
  end loop;

  if v_bot_nick is null then
    v_bot_nick := 'AI 봇 ' || (v_seat + 1)::text;
  end if;

  v_bot_style := v_styles[1 + floor(random() * array_length(v_styles, 1))::integer];

  -- Bots NEVER touch player_profiles or ranked_queue (user_id IS NULL)
  insert into public.players (
    room_id,
    user_id,
    nickname,
    seat_index,
    chips,
    hand_start_chips,
    is_bot,
    bot_style
  )
  values (
    p_room_id,
    null,
    v_bot_nick,
    v_seat,
    1000,
    1000,
    true,
    v_bot_style
  )
  returning * into v_player;

  update public.rooms
  set
    last_action_text = v_bot_nick || '가 연습방에 참여했습니다.',
    updated_at = now()
  where id = p_room_id;

  return v_player;
end;
$$;

revoke all on function public.add_bot_to_room(uuid) from public, anon;
grant execute on function public.add_bot_to_room(uuid) to authenticated;

create or replace function public.remove_bot_from_room(
  p_room_id uuid,
  p_player_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_deleted_nick text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  if v_room.game_mode <> 'online' or v_room.is_ranked = true then
    raise exception 'BOTS_NOT_ALLOWED';
  end if;

  if v_room.host_user_id <> v_uid then
    raise exception 'HOST_ONLY';
  end if;

  if v_room.status <> 'waiting' then
    raise exception 'ROOM_ALREADY_STARTED';
  end if;

  delete from public.players
  where id = p_player_id
    and room_id = p_room_id
    and is_bot = true
  returning nickname into v_deleted_nick;

  if not found then
    raise exception 'BOT_NOT_FOUND';
  end if;

  update public.rooms
  set
    last_action_text = v_deleted_nick || '가 대기실에서 제거되었습니다.',
    updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'removed', true,
    'player_id', p_player_id
  );
end;
$$;

revoke all on function public.remove_bot_from_room(uuid, uuid) from public, anon;
grant execute on function public.remove_bot_from_room(uuid, uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Zero-Human Auto-Finish Safety Guard (Prevents Infinite Bot-Only Games!)
--    - Case A: 0 humans with has_left = false remain -> finish ('humans_left')
--    - Case B: 0 surviving humans (chips > 0 / live bet) & >= 2 surviving bots ->
--              rank surviving bots by chips DESC and finish ('humans_eliminated')
-- ----------------------------------------------------------------------------

create or replace function public.check_and_finalize_bot_practice_end(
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
  v_present_humans integer := 0;
  v_surviving_humans integer := 0;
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

  -- Strictly private online friendly practice rooms with bots ONLY
  if v_room.game_mode <> 'online' or v_room.is_ranked = true or v_room.status <> 'playing' then
    return jsonb_build_object('finished', false, 'reason', 'NOT_FRIENDLY_PLAYING');
  end if;

  select exists (
    select 1
    from public.players
    where room_id = p_room_id
      and is_bot = true
  ) into v_has_bots;

  if not v_has_bots then
    return jsonb_build_object('finished', false, 'reason', 'NO_BOTS_IN_ROOM');
  end if;

  select
    count(*) filter (where is_bot = false and has_left = false),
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
    v_present_humans,
    v_surviving_humans,
    v_surviving_bots
  from public.players
  where room_id = p_room_id;

  -- Case A: Every human user has explicitly left -> shut down immediately
  if v_present_humans = 0 then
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
      finish_reason = 'humans_left',
      last_action_text = '모든 플레이어 퇴장으로 연습 게임이 종료되었습니다.',
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'finished', true,
      'finish_reason', 'humans_left'
    );
  end if;

  -- Case B: All human players busted (0 surviving humans), 2+ bots still alive ->
  --         immediately finalize remaining bot standings by chips DESC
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
      finish_reason = 'humans_eliminated',
      last_action_text = '모든 플레이어 탈락으로 연습 게임이 종료되었습니다.',
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'finished', true,
      'finish_reason', 'humans_eliminated'
    );
  end if;

  return jsonb_build_object('finished', false, 'reason', 'HUMANS_STILL_ACTIVE');
end;
$$;

revoke all on function public.check_and_finalize_bot_practice_end(uuid) from public, anon, authenticated;
grant execute on function public.check_and_finalize_bot_practice_end(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 5. Server-Side AI Bot Poker Heuristic (Internal private schema ONLY)
--    Evaluates 0.05..0.99 normalized hand strength from private hole cards + board
-- ----------------------------------------------------------------------------

create or replace function private.card_rank_value(p_card text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case left(p_card, 1)
    when '2' then 2
    when '3' then 3
    when '4' then 4
    when '5' then 5
    when '6' then 6
    when '7' then 7
    when '8' then 8
    when '9' then 9
    when 'T' then 10
    when 'J' then 11
    when 'Q' then 12
    when 'K' then 13
    when 'A' then 14
    else 0
  end;
$$;

create or replace function private.evaluate_bot_hand_strength(
  p_hole text[],
  p_board text[]
)
returns numeric
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_r1 integer;
  v_r2 integer;
  v_s1 text;
  v_s2 text;
  v_hi integer;
  v_lo integer;
  v_gap integer;
  v_score numeric := 0.35;
  v_board_len integer := coalesce(cardinality(p_board), 0);
  v_all text[];
  v_max_count integer := 1;
  v_second_count integer := 1;
  v_best_group_rank integer := 0;
  v_board_max_rank integer := 0;
  v_board_top_count integer := 1;
  v_hole_hits_board boolean := false;
  v_hole_hits_top boolean := false;
  v_has_flush boolean := false;
  v_hole_in_flush boolean := false;
  v_has_flush_draw boolean := false;
  v_has_straight boolean := false;
  v_has_straight_draw boolean := false;
  v_distinct_ranks integer[];
  v_i integer;
  v_run integer := 1;
  v_max_run integer := 1;
begin
  if coalesce(cardinality(p_hole), 0) <> 2 then
    return 0.42;
  end if;

  v_r1 := private.card_rank_value(p_hole[1]);
  v_r2 := private.card_rank_value(p_hole[2]);
  v_s1 := right(p_hole[1], 1);
  v_s2 := right(p_hole[2], 1);
  v_hi := greatest(v_r1, v_r2);
  v_lo := least(v_r1, v_r2);
  v_gap := v_hi - v_lo;

  -- Preflop heuristic (pocket pairs, high cards, suited, connectors)
  if v_board_len < 3 then
    if v_hi = v_lo then
      if v_hi >= 12 then
        v_score := 0.90 + (v_hi - 12) * 0.04; -- QQ=0.90, KK=0.94, AA=0.98
      elsif v_hi >= 9 then
        v_score := 0.78 + (v_hi - 9) * 0.04; -- 99..JJ
      elsif v_hi >= 6 then
        v_score := 0.66 + (v_hi - 6) * 0.04; -- 66..88
      else
        v_score := 0.56 + (v_hi - 2) * 0.025; -- 22..55
      end if;
    else
      v_score := case v_hi
        when 14 then 0.44
        when 13 then 0.36
        when 12 then 0.30
        when 11 then 0.25
        when 10 then 0.21
        else 0.10 + (v_hi - 2) * 0.012
      end;

      v_score := v_score + case v_lo
        when 13 then 0.27
        when 12 then 0.22
        when 11 then 0.18
        when 10 then 0.15
        else (v_lo - 2) * 0.013
      end;

      if v_s1 = v_s2 then
        v_score := v_score + 0.08;
      end if;

      if v_gap = 1 then
        v_score := v_score + 0.07;
      elsif v_gap = 2 then
        v_score := v_score + 0.04;
      elsif v_gap = 3 then
        v_score := v_score + 0.01;
      elsif v_gap >= 5 then
        v_score := v_score - 0.05;
      end if;
    end if;

    return least(0.98, greatest(0.08, v_score));
  end if;

  -- Postflop heuristic (5~7 combined cards: made hands + flop/turn draws)
  v_all := p_hole || p_board;

  -- Rank multiplicity across all cards
  with ranks as (
    select private.card_rank_value(c) as rk
    from unnest(v_all) as c
  ),
  grouped as (
    select rk, count(*)::integer as cnt
    from ranks
    group by rk
    order by cnt desc, rk desc
  )
  select
    coalesce((select cnt from grouped limit 1), 1),
    coalesce((select cnt from grouped offset 1 limit 1), 1),
    coalesce((select rk from grouped limit 1), 0)
  into v_max_count, v_second_count, v_best_group_rank;

  -- Board-only structure (distinguish real pairs vs board-paired air)
  with br as (
    select private.card_rank_value(c) as rk
    from unnest(p_board) as c
  ),
  bg as (
    select rk, count(*)::integer as cnt
    from br
    group by rk
    order by cnt desc, rk desc
  )
  select
    coalesce((select max(rk) from br), 0),
    coalesce((select cnt from bg limit 1), 1)
  into v_board_max_rank, v_board_top_count;

  select exists (
    select 1
    from unnest(p_board) as c
    where private.card_rank_value(c) in (v_r1, v_r2)
  ) into v_hole_hits_board;

  v_hole_hits_top := (v_r1 = v_board_max_rank or v_r2 = v_board_max_rank);

  -- Suit counts (made flush & flop/turn flush draw using at least 1 hole card)
  with suits as (
    select
      right(c, 1) as st,
      count(*)::integer as cnt
    from unnest(v_all) as c
    group by right(c, 1)
  )
  select
    exists (select 1 from suits where cnt >= 5),
    exists (select 1 from suits where cnt >= 5 and st in (v_s1, v_s2)),
    exists (select 1 from suits where cnt = 4 and st in (v_s1, v_s2))
  into v_has_flush, v_hole_in_flush, v_has_flush_draw;

  -- Distinct sorted ranks (include Ace as 1 for A-2-3-4-5 wheel straight detection)
  select array_agg(rk order by rk asc)
  into v_distinct_ranks
  from (
    select distinct private.card_rank_value(c) as rk from unnest(v_all) as c
    union
    select 1 as rk
    where exists (
      select 1 from unnest(v_all) as c where private.card_rank_value(c) = 14
    )
  ) t;

  if coalesce(array_length(v_distinct_ranks, 1), 0) >= 2 then
    for v_i in 2..array_length(v_distinct_ranks, 1) loop
      if v_distinct_ranks[v_i] = v_distinct_ranks[v_i - 1] + 1 then
        v_run := v_run + 1;
        if v_run > v_max_run then
          v_max_run := v_run;
        end if;
      else
        v_run := 1;
      end if;
    end loop;
  end if;

  v_has_straight := (v_max_run >= 5);
  v_has_straight_draw := (v_max_run = 4 and v_board_len < 5);

  -- Assign normalized postflop strength
  if v_max_count >= 4 then
    v_score := 0.98;
  elsif v_max_count = 3 and v_second_count >= 2 then
    v_score := 0.95;
  elsif v_has_flush then
    v_score := case when v_hole_in_flush then 0.91 else 0.66 end;
  elsif v_has_straight then
    v_score := 0.87;
  elsif v_max_count = 3 then
    if v_hole_hits_board or v_r1 = v_r2 then
      v_score := 0.82 + (v_best_group_rank::numeric / 100.0);
    else
      v_score := 0.44 + (v_hi::numeric / 100.0); -- board trips only
    end if;
  elsif v_max_count = 2 and v_second_count = 2 then
    if v_hole_hits_board or v_r1 = v_r2 then
      v_score := 0.74 + (v_best_group_rank::numeric / 200.0);
    else
      v_score := 0.36 + (v_hi::numeric / 100.0); -- board two-pair only
    end if;
  elsif v_max_count = 2 then
    if v_r1 = v_r2 and v_r1 > v_board_max_rank then
      v_score := 0.72; -- overpair
    elsif v_hole_hits_top then
      v_score := 0.64 + (v_lo::numeric / 200.0); -- top pair + kicker
    elsif v_hole_hits_board or v_r1 = v_r2 then
      v_score := 0.50 + (v_hi::numeric / 200.0); -- middle/bottom pair or underpair
    else
      v_score := 0.24 + (v_hi::numeric / 100.0); -- board pair only (effectively high card)
    end if;
  else
    -- High card / draws
    if v_board_len < 5 and v_has_flush_draw and v_has_straight_draw then
      v_score := 0.63;
    elsif v_board_len < 5 and v_has_flush_draw then
      v_score := 0.53;
    elsif v_board_len < 5 and v_has_straight_draw then
      v_score := 0.47;
    elsif v_hi = 14 then
      v_score := 0.34;
    elsif v_hi = 13 then
      v_score := 0.28;
    else
      v_score := 0.16 + (v_hi::numeric / 120.0);
    end if;
  end if;

  -- Slight boost if holding a pair + live flush/straight draw on flop/turn
  if v_board_len < 5 and v_score < 0.75 and (v_has_flush_draw or v_has_straight_draw) then
    v_score := least(0.76, v_score + 0.08);
  end if;

  return least(0.99, greatest(0.08, v_score));
end;
$$;

revoke all on function private.card_rank_value(text) from public, anon, authenticated;
revoke all on function private.evaluate_bot_hand_strength(text[], text[]) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Server-Side AI Bot Turn Execution RPC:
--    public.execute_bot_turn(
--      p_room_id uuid,
--      p_expected_turn_player_id uuid,
--      p_expected_hand_number integer,
--      p_expected_street text
--    )
-- ----------------------------------------------------------------------------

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
  v_strength numeric;
  v_style_bias numeric := 0;
  v_raise_agg numeric := 0.35;
  v_bluff_prob numeric := 0.08;
  v_eff numeric;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_bb integer;
  v_to_call integer;
  v_call_amt integer;
  v_can_check boolean;
  v_max_raise_to integer;
  v_raw_min_raise_to integer;
  v_min_raise_to integer;
  v_can_raise boolean;
  v_bot_raise_allowed boolean;
  v_pot_odds numeric;
  v_stack_ratio numeric;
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

  -- Strictly private online friendly practice rooms ONLY
  if v_room.game_mode <> 'online' or v_room.is_ranked = true then
    raise exception 'BOTS_NOT_ALLOWED';
  end if;

  -- Idempotent concurrent-call guards (return SKIPPED cleanly instead of erroring)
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

  -- Ensure deck/hole cards exist on Hand #1 if first actor is a bot right after startGame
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

  v_strength := private.evaluate_bot_hand_strength(
    coalesce(v_hole_cards, '{}'::text[]),
    coalesce(v_room.community_cards, '{}'::text[])
  );

  if v_actor.bot_style = 'tight' then
    v_style_bias := -0.08;
    v_raise_agg := 0.22;
    v_bluff_prob := 0.04;
  elsif v_actor.bot_style = 'aggressive' then
    v_style_bias := 0.09;
    v_raise_agg := 0.52;
    v_bluff_prob := 0.16;
  else
    v_style_bias := 0.00;
    v_raise_agg := 0.36;
    v_bluff_prob := 0.09;
  end if;

  v_eff := least(0.99, greatest(0.05, v_strength + v_style_bias + (random() - 0.5) * 0.12));

  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];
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

  -- Anti-infinite re-raise guard: cap bot raises at 2 raises per street
  v_bot_raise_allowed := v_can_raise and (coalesce(v_room.street_raise_count, 0) < 2);

  if v_can_check then
    -- Free check available: NEVER fold
    if v_bot_raise_allowed
      and (
        v_eff >= 0.68
        or (v_eff >= 0.54 and random() < v_raise_agg)
        or (random() < v_bluff_prob)
      ) then
      v_action := 'raise';
      if v_room.street = 'preflop' then
        v_target_bet := v_bb * (case when v_eff >= 0.85 then 3 else 2 end) + (case when random() < 0.5 then v_bb / 2 else 0 end);
      else
        v_target_bet := round((greatest(v_bb, v_room.pot) * (0.45 + random() * 0.30)) / 5.0)::integer * 5;
      end if;
      -- Commit all-in cleanly if raise leaves < 25% of remaining stack
      if v_target_bet >= v_actor.current_bet + floor(v_actor.chips * 0.75)::integer then
        v_target_bet := v_max_raise_to;
      end if;
      v_target_bet := least(v_max_raise_to, greatest(v_min_raise_to, v_target_bet));
    else
      v_action := 'check';
    end if;
  else
    -- Facing a bet/raise: weigh pot odds, stack commitment, hand strength & style
    v_pot_odds := v_call_amt::numeric / greatest(1, v_room.pot + v_call_amt)::numeric;
    v_stack_ratio := v_call_amt::numeric / greatest(1, v_actor.chips)::numeric;

    if v_bot_raise_allowed
      and (
        v_eff >= 0.80
        or (v_eff >= 0.70 and random() < v_raise_agg)
        or (v_stack_ratio < 0.25 and random() < (v_bluff_prob * 0.6))
      ) then
      v_action := 'raise';
      if v_eff >= 0.90 and v_actor.chips <= greatest(v_bb * 4, (v_room.pot * 1.5)::integer) then
        v_target_bet := v_max_raise_to;
      else
        v_target_bet := v_room.current_bet
          + greatest(
              v_room.min_raise,
              round(((v_room.pot * 0.55) + v_to_call) / 5.0)::integer * 5
            );
      end if;
      if v_target_bet >= v_actor.current_bet + floor(v_actor.chips * 0.78)::integer then
        v_target_bet := v_max_raise_to;
      end if;
      v_target_bet := least(v_max_raise_to, greatest(v_min_raise_to, v_target_bet));
    elsif v_eff >= least(0.66, v_pot_odds + 0.14)
      or (v_to_call <= v_bb and v_eff >= 0.34)
      or (v_call_amt <= greatest(5, v_room.pot / 6) and v_eff >= 0.28) then
      v_action := 'call';
    else
      v_action := 'fold';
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
-- 7. Update Existing Online RPCs for Bot Compatibility, Host Safety & Case A/B
-- ----------------------------------------------------------------------------

-- 7A. settle_online_hand (service_role ONLY — Zero-Trust lock preserved!)
--     Accepts player_id (and legacy user_id) keys in p_total_returns;
--     triggers check_and_finalize_bot_practice_end for Case B (all humans busted)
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
    p_result_json
  );

  update public.rooms
  set
    status = v_next_status,
    street = 'showdown',
    pot = 0,
    current_bet = 0,
    street_raise_count = 0,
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
    -- Check friendly bot-practice zero-human finish (Case A / Case B) BEFORE general TKO
    v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
    if not coalesce((v_bot_end->>'finished')::boolean, false) then
      perform public.check_and_finalize_forfeit_victory(p_room_id);
    end if;
  end if;

  return p_result_json;
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- 7B. check_and_finalize_forfeit_victory: delegates bot zero-human check & never assigns null host_user_id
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

  -- Check friendly bot practice zero-human end condition first
  if v_room.is_ranked = false then
    v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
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

-- 7C. handle_turn_timeout: bot-safe fallback (auto check/fold without Sit-Out) + human-only host transfer
create or replace function public.handle_turn_timeout(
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
  v_actor public.players%rowtype;
  v_can_check boolean;
  v_action text;
  v_new_timeouts integer;
  v_new_sitting_out boolean;
  v_host_user_id uuid;
  v_replacement_host_uid uuid;
  v_action_text text;
  v_contender_count integer;
  v_next_actor public.players%rowtype;
  v_next_deadline timestamptz;
  v_actionable_count integer;
  v_alive_count integer;
  v_next_street text;
  v_street_label text;
  v_bb integer;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_has_room_timer boolean;
  v_tko jsonb;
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
    return jsonb_build_object('acted', false, 'reason', 'TIMER_DISABLED');
  end if;

  if v_room.status <> 'playing' or v_room.street = 'showdown' or v_room.current_turn_seat is null then
    return jsonb_build_object('acted', false, 'reason', 'NO_ACTIVE_TURN');
  end if;

  if v_room.turn_deadline_at is null or now() < v_room.turn_deadline_at then
    return jsonb_build_object(
      'acted', false,
      'reason', 'NOT_EXPIRED',
      'server_now', now(),
      'turn_deadline_at', v_room.turn_deadline_at
    );
  end if;

  select * into v_actor
  from public.players
  where room_id = p_room_id
    and seat_index = v_room.current_turn_seat
  for update;

  if not found or v_actor.is_eliminated or v_actor.is_folded or v_actor.is_all_in then
    return jsonb_build_object('acted', false, 'reason', 'INVALID_ACTOR');
  end if;

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);

  if not v_has_room_timer and not v_actor.is_sitting_out then
    return jsonb_build_object('acted', false, 'reason', 'TIMER_DISABLED');
  end if;

  -- Bot fallback safety: auto check/fold without Sit-Out status corruption
  if v_actor.is_bot then
    v_can_check := (v_actor.current_bet >= v_room.current_bet);
    v_action := case when v_can_check then 'check' else 'fold' end;
    v_new_timeouts := 0;
    v_new_sitting_out := false;
    v_action_text := v_actor.nickname || case when v_can_check then ' 체크' else ' 폴드' end;
  elsif v_actor.is_sitting_out then
    v_can_check := false;
    v_action := 'fold';
    v_new_timeouts := v_actor.consecutive_timeouts;
    v_new_sitting_out := true;
    v_action_text := v_actor.nickname || ' 자리 비움 자동 폴드';
  else
    v_can_check := (v_actor.current_bet >= v_room.current_bet);
    v_action := case when v_can_check then 'check' else 'fold' end;
    v_new_timeouts := v_actor.consecutive_timeouts + 1;
    v_new_sitting_out := (v_new_timeouts >= 2);
    v_action_text := v_actor.nickname || ' 시간 초과 자동 ' || case when v_can_check then '체크' else '폴드' end
      || case when v_new_sitting_out then ' (자리 비움)' else '' end;
  end if;

  update public.players
  set
    is_folded = case when v_action = 'fold' then true else is_folded end,
    has_acted = true,
    consecutive_timeouts = v_new_timeouts,
    is_sitting_out = v_new_sitting_out
  where id = v_actor.id;

  v_tko := public.check_and_finalize_forfeit_victory(p_room_id);
  if coalesce((v_tko->>'finished')::boolean, false) then
    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'forfeit_finished', true,
      'forfeit', v_tko
    );
  end if;

  -- Transfer host ONLY to another active human (NEVER a bot!)
  v_host_user_id := v_room.host_user_id;
  if (not v_actor.is_bot and v_new_sitting_out and v_actor.user_id = v_room.host_user_id)
    or exists (
      select 1
      from public.players p
      where p.room_id = p_room_id
        and p.user_id = v_room.host_user_id
        and (p.is_sitting_out = true or p.is_eliminated = true)
    ) then
    select p.user_id
    into v_replacement_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.has_left = false
      and p.user_id <> v_room.host_user_id
    order by p.seat_index asc
    limit 1;

    if v_replacement_host_uid is not null then
      v_host_user_id := v_replacement_host_uid;
    end if;
  end if;

  select count(*)
  into v_contender_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false;

  if v_contender_count <= 1 then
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

    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'entered_showdown', true,
      'host_user_id', v_host_user_id
    );
  end if;

  select * into v_next_actor
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false
    and is_all_in = false
    and (has_acted = false or current_bet < v_room.current_bet)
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
      host_user_id = v_host_user_id,
      current_turn_seat = v_next_actor.seat_index,
      turn_deadline_at = v_next_deadline,
      last_action_text = v_action_text,
      version = version + 1,
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'next_turn_seat', v_next_actor.seat_index,
      'host_user_id', v_host_user_id
    );
  end if;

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

    return jsonb_build_object(
      'acted', true,
      'action', v_action,
      'actor_user_id', v_actor.user_id,
      'sitting_out', v_new_sitting_out,
      'entered_showdown', true,
      'host_user_id', v_host_user_id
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

  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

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

  return jsonb_build_object(
    'acted', true,
    'action', v_action,
    'actor_user_id', v_actor.user_id,
    'sitting_out', v_new_sitting_out,
    'next_street', v_next_street,
    'next_turn_seat', v_next_actor.seat_index,
    'host_user_id', v_host_user_id
  );
end;
$$;

revoke all on function public.handle_turn_timeout(uuid) from public, anon;
grant execute on function public.handle_turn_timeout(uuid) to authenticated;

-- 7D. toggle_sit_out: host transfer selects human players only
create or replace function public.toggle_sit_out(
  p_room_id uuid,
  p_sit_out boolean
)
returns public.players
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_player public.players%rowtype;
  v_target_sit_out boolean := coalesce(p_sit_out, false);
  v_host_user_id uuid;
  v_host_inactive boolean := false;
  v_replacement_host_uid uuid;
  v_has_room_timer boolean;
  v_next_deadline timestamptz;
  v_active_count integer := 0;
  v_next_solo_hands integer;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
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

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
  for update;

  if not found then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  update public.players
  set
    is_sitting_out = v_target_sit_out,
    has_left = case when v_target_sit_out = false then false else has_left end,
    consecutive_timeouts = case when v_target_sit_out = false then 0 else consecutive_timeouts end
  where id = v_player.id
  returning * into v_player;

  v_host_user_id := v_room.host_user_id;

  if v_target_sit_out = false and v_player.is_eliminated = false then
    select (p.is_sitting_out or p.is_eliminated)
    into v_host_inactive
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_room.host_user_id;

    if not found or coalesce(v_host_inactive, true) then
      v_host_user_id := v_player.user_id;
    end if;
  elsif v_target_sit_out = true and v_player.user_id = v_room.host_user_id then
    select p.user_id
    into v_replacement_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.has_left = false
      and p.user_id <> v_player.user_id
    order by p.seat_index asc
    limit 1;

    if v_replacement_host_uid is not null then
      v_host_user_id := v_replacement_host_uid;
    end if;
  end if;

  select count(*)
  into v_active_count
  from public.players p
  where p.room_id = p_room_id
    and p.is_eliminated = false
    and (p.chips > 0 or p.total_hand_bet > 0 or p.is_all_in = true)
    and p.is_sitting_out = false
    and p.has_left = false;

  v_next_solo_hands := case when v_active_count >= 2 then 0 else v_room.solo_active_hands end;

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_next_deadline := v_room.turn_deadline_at;

  if v_room.status = 'playing'
    and v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index then
    if v_player.is_sitting_out then
      v_next_deadline := least(
        coalesce(v_room.turn_deadline_at, now() + interval '2 seconds'),
        now() + interval '2 seconds'
      );
    elsif v_has_room_timer then
      v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
    else
      v_next_deadline := null;
    end if;
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
    turn_deadline_at = v_next_deadline,
    solo_active_hands = v_next_solo_hands,
    updated_at = now()
  where id = p_room_id;

  if v_room.status = 'playing' and v_target_sit_out = true then
    perform public.check_and_finalize_forfeit_victory(p_room_id);
  end if;

  return v_player;
end;
$$;

revoke all on function public.toggle_sit_out(uuid, boolean) from public, anon;
grant execute on function public.toggle_sit_out(uuid, boolean) to authenticated;

-- 7E. auto_start_next_hand: resets street_raise_count, checks Case A/B, human-only host transfer
create or replace function public.auto_start_next_hand(
  p_room_id uuid,
  p_expected_hand_number integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_settled_at timestamptz;
  v_survivor_count integer;
  v_tko jsonb;
  v_next_hand_number integer;
  v_next_dealer_seat integer;
  v_sb_seat integer;
  v_bb_seat integer;
  v_blind_sbs integer[] := array[5, 10, 20, 40, 50, 100];
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_level_idx integer;
  v_sb integer;
  v_bb integer;
  v_sb_player public.players%rowtype;
  v_bb_player public.players%rowtype;
  v_sb_posted integer := 0;
  v_bb_posted integer := 0;
  v_pot integer := 0;
  v_current_bet integer := 0;
  v_actionable_count integer;
  v_needs_call boolean;
  v_next_street text;
  v_first_actor public.players%rowtype;
  v_first_turn_seat integer := null;
  v_next_deadline timestamptz := null;
  v_host_user_id uuid;
  v_replacement_host_uid uuid;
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

  if v_room.game_mode <> 'online' or v_room.turn_timer_seconds is null or v_room.turn_timer_seconds <= 0 then
    return jsonb_build_object('started', false, 'reason', 'TIMER_DISABLED');
  end if;

  if v_room.status <> 'playing' then
    return jsonb_build_object('started', false, 'reason', 'NOT_PLAYING');
  end if;

  if v_room.hand_number <> p_expected_hand_number then
    return jsonb_build_object(
      'started', false,
      'reason', 'ALREADY_ADVANCED',
      'current_hand_number', v_room.hand_number
    );
  end if;

  if v_room.street <> 'showdown' or v_room.pot <> 0 then
    return jsonb_build_object('started', false, 'reason', 'HAND_NOT_SETTLED');
  end if;

  select created_at
  into v_settled_at
  from public.hand_settlements
  where room_id = p_room_id
    and hand_number = p_expected_hand_number;

  if not found then
    return jsonb_build_object('started', false, 'reason', 'SETTLEMENT_MISSING');
  end if;

  if now() < v_settled_at + interval '4500 milliseconds' then
    return jsonb_build_object(
      'started', false,
      'reason', 'COOLDOWN_ACTIVE',
      'server_now', now(),
      'ready_at', v_settled_at + interval '5 seconds'
    );
  end if;

  select count(*)
  into v_survivor_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and chips > 0;

  if v_survivor_count < 2 then
    return jsonb_build_object('started', false, 'reason', 'NOT_ENOUGH_SURVIVORS');
  end if;

  v_tko := public.check_and_finalize_forfeit_victory(p_room_id);
  if coalesce((v_tko->>'finished')::boolean, false) then
    return jsonb_build_object(
      'started', false,
      'reason', 'FORFEIT_FINISHED',
      'forfeit', v_tko
    );
  end if;

  v_host_user_id := v_room.host_user_id;
  if exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_room.host_user_id
      and (p.is_eliminated = true or p.is_sitting_out = true)
  ) then
    select p.user_id
    into v_replacement_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.has_left = false
      and p.user_id <> v_room.host_user_id
    order by p.seat_index asc
    limit 1;

    if v_replacement_host_uid is not null then
      v_host_user_id := v_replacement_host_uid;
    end if;
  end if;

  select seat_index
  into v_next_dealer_seat
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and chips > 0
  order by
    case when seat_index > v_room.dealer_seat then 0 else 1 end asc,
    seat_index asc
  limit 1;

  v_next_hand_number := v_room.hand_number + 1;
  v_level_idx := least(((greatest(v_next_hand_number, 1) - 1) / 8) + 1, array_length(v_blind_sbs, 1));
  v_sb := v_blind_sbs[v_level_idx];
  v_bb := v_blind_bbs[v_level_idx];

  update public.players
  set
    hand_start_chips = chips,
    current_bet = 0,
    total_hand_bet = 0,
    is_folded = is_eliminated,
    is_all_in = false,
    has_acted = false
  where room_id = p_room_id;

  if v_survivor_count = 2 then
    v_sb_seat := v_next_dealer_seat;
    select seat_index
    into v_bb_seat
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0
      and seat_index <> v_next_dealer_seat
    order by seat_index asc
    limit 1;
  else
    select seat_index
    into v_sb_seat
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0
    order by
      case when seat_index > v_next_dealer_seat then 0 else 1 end asc,
      seat_index asc
    limit 1;

    select seat_index
    into v_bb_seat
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and chips > 0
    order by
      case when seat_index > v_sb_seat then 0 else 1 end asc,
      seat_index asc
    limit 1;
  end if;

  select * into v_sb_player
  from public.players
  where room_id = p_room_id
    and seat_index = v_sb_seat
  for update;

  if found then
    v_sb_posted := least(v_sb_player.chips, v_sb);
    update public.players
    set
      chips = chips - v_sb_posted,
      current_bet = v_sb_posted,
      total_hand_bet = v_sb_posted,
      is_all_in = (chips - v_sb_posted = 0)
    where id = v_sb_player.id
    returning * into v_sb_player;
    v_pot := v_pot + v_sb_posted;
  end if;

  select * into v_bb_player
  from public.players
  where room_id = p_room_id
    and seat_index = v_bb_seat
  for update;

  if found then
    v_bb_posted := least(v_bb_player.chips, v_bb);
    update public.players
    set
      chips = chips - v_bb_posted,
      current_bet = v_bb_posted,
      total_hand_bet = v_bb_posted,
      is_all_in = (chips - v_bb_posted = 0)
    where id = v_bb_player.id
    returning * into v_bb_player;
    v_pot := v_pot + v_bb_posted;
  end if;

  v_current_bet := greatest(v_sb_posted, v_bb_posted);

  select count(*)
  into v_actionable_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false
    and is_all_in = false;

  select exists (
    select 1
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false
      and is_all_in = false
      and current_bet < v_current_bet
  ) into v_needs_call;

  if v_actionable_count = 0 or (v_actionable_count = 1 and not v_needs_call) then
    v_next_street := 'showdown';
    v_first_turn_seat := null;
    v_next_deadline := null;
  else
    v_next_street := 'preflop';

    if v_survivor_count = 2 then
      if v_sb_player.id is not null and not v_sb_player.is_all_in then
        v_first_actor := v_sb_player;
      elsif v_bb_player.id is not null and not v_bb_player.is_all_in then
        v_first_actor := v_bb_player;
      else
        select * into v_first_actor
        from public.players
        where room_id = p_room_id
          and is_eliminated = false
          and is_folded = false
          and is_all_in = false
        order by seat_index asc
        limit 1;
      end if;
    else
      select * into v_first_actor
      from public.players
      where room_id = p_room_id
        and is_eliminated = false
        and is_folded = false
        and is_all_in = false
      order by
        case when seat_index > coalesce(v_bb_seat, v_next_dealer_seat) then 0 else 1 end asc,
        seat_index asc
      limit 1;
    end if;

    v_first_turn_seat := v_first_actor.seat_index;

    if v_first_actor.is_sitting_out then
      v_next_deadline := now() + interval '2 seconds';
    else
      v_next_deadline := now() + make_interval(secs => v_room.turn_timer_seconds);
    end if;
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
    status = 'playing',
    hand_number = v_next_hand_number,
    street = v_next_street,
    pot = v_pot,
    current_bet = v_current_bet,
    min_raise = v_bb,
    dealer_seat = v_next_dealer_seat,
    current_turn_seat = v_first_turn_seat,
    last_aggressor_seat = v_bb_seat,
    street_raise_count = 0,
    community_cards = '{}'::text[],
    turn_deadline_at = v_next_deadline,
    last_action_text = '핸드 #' || v_next_hand_number || ' 자동 시작 (블라인드 ' || v_sb || '/' || v_bb || ')',
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  perform public.deal_online_hand(p_room_id);

  return jsonb_build_object(
    'started', true,
    'hand_number', v_next_hand_number,
    'street', v_next_street,
    'current_turn_seat', v_first_turn_seat,
    'host_user_id', v_host_user_id
  );
end;
$$;

revoke all on function public.auto_start_next_hand(uuid, integer) from public, anon;
grant execute on function public.auto_start_next_hand(uuid, integer) to authenticated;

-- 7F. leave_online_room:
--     - Waiting room: deletes room if 0 humans remain (even if bots exist); transfers host to humans only
--     - Playing room: immediately finishes friendly bot room when last human leaves (Case A)
create or replace function public.leave_online_room(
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
  v_remaining_humans integer;
  v_next_host_uid uuid;
  v_next_host_nick text;
  v_host_user_id uuid;
  v_has_room_timer boolean;
  v_action_text text;
  v_contender_count integer;
  v_next_actor public.players%rowtype;
  v_next_deadline timestamptz;
  v_actionable_count integer;
  v_alive_count integer;
  v_next_street text;
  v_street_label text;
  v_bb integer;
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_tko jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    return jsonb_build_object('left', true, 'mode', 'room_not_found');
  end if;

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
  for update;

  if not found then
    return jsonb_build_object('left', true, 'mode', 'not_member');
  end if;

  -- Branch A: Waiting Room -> delete leaving human; if 0 humans remain, close room cleanly
  if v_room.status = 'waiting' then
    delete from public.players
    where id = v_player.id;

    select count(*)
    into v_remaining_humans
    from public.players
    where room_id = p_room_id
      and is_bot = false
      and user_id is not null;

    if v_remaining_humans = 0 then
      delete from public.rooms
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'waiting_room_closed',
        'room_closed', true
      );
    end if;

    if v_room.host_user_id = v_uid then
      select p.user_id, p.nickname
      into v_next_host_uid, v_next_host_nick
      from public.players p
      where p.room_id = p_room_id
        and p.is_bot = false
        and p.user_id is not null
      order by p.seat_index asc
      limit 1;

      update public.rooms
      set
        host_user_id = v_next_host_uid,
        last_action_text = v_player.nickname || '님 퇴장 · ' || v_next_host_nick || '님이 새 방장이 되었습니다.',
        updated_at = now()
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'waiting_host_transferred',
        'host_user_id', v_next_host_uid
      );
    end if;

    update public.rooms
    set
      last_action_text = v_player.nickname || '님이 대기실에서 나갔습니다.',
      updated_at = now()
    where id = p_room_id;

    return jsonb_build_object('left', true, 'mode', 'waiting_deleted');
  end if;

  if v_room.status <> 'playing' or v_room.game_mode <> 'online' then
    return jsonb_build_object('left', true, 'mode', 'noop');
  end if;

  v_has_room_timer := (v_room.turn_timer_seconds is not null and v_room.turn_timer_seconds > 0);
  v_host_user_id := v_room.host_user_id;

  update public.players
  set
    is_sitting_out = true,
    has_left = true
  where id = v_player.id;

  -- Immediately handles Case A (0 humans left in bot room) & regular TKO
  v_tko := public.check_and_finalize_forfeit_victory(p_room_id);
  if coalesce((v_tko->>'finished')::boolean, false) then
    return jsonb_build_object(
      'left', true,
      'mode', 'playing_forfeit_finished',
      'forfeit', v_tko
    );
  end if;

  if v_room.host_user_id = v_uid then
    select p.user_id
    into v_next_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.is_eliminated = false
      and p.is_sitting_out = false
      and p.has_left = false
      and p.user_id <> v_uid
    order by p.seat_index asc
    limit 1;

    if v_next_host_uid is not null then
      v_host_user_id := v_next_host_uid;
    end if;
  end if;

  if v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index
    and v_player.is_eliminated = false
    and v_player.is_folded = false
    and v_player.is_all_in = false then

    v_action_text := v_player.nickname || ' 퇴장 자동 폴드 (이탈)';

    update public.players
    set
      is_sitting_out = true,
      has_left = true,
      is_folded = true,
      has_acted = true
    where id = v_player.id;

    select count(*)
    into v_contender_count
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and is_folded = false;

    if v_contender_count <= 1 then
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

      return jsonb_build_object(
        'left', true,
        'mode', 'playing_sit_out_folded',
        'entered_showdown', true,
        'host_user_id', v_host_user_id
      );
    end if;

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

      return jsonb_build_object(
        'left', true,
        'mode', 'playing_sit_out_folded',
        'next_turn_seat', v_next_actor.seat_index,
        'host_user_id', v_host_user_id
      );
    end if;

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

      return jsonb_build_object(
        'left', true,
        'mode', 'playing_sit_out_folded',
        'entered_showdown', true,
        'host_user_id', v_host_user_id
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

    v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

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

    return jsonb_build_object(
      'left', true,
      'mode', 'playing_sit_out_folded',
      'next_street', v_next_street,
      'next_turn_seat', v_next_actor.seat_index,
      'host_user_id', v_host_user_id
    );
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
    last_action_text = case
      when v_host_user_id <> v_room.host_user_id
        then v_player.nickname || '님 퇴장 (이탈 · 방장 위임)'
      else v_player.nickname || '님 퇴장 (이탈)'
    end,
    updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'left', true,
    'mode', 'playing_sit_out',
    'host_user_id', v_host_user_id
  );
end;
$$;

revoke all on function public.leave_online_room(uuid) from public, anon;
grant execute on function public.leave_online_room(uuid) to authenticated;

-- 7G. commit_game_state: tracks street_raise_count on human raises & resets on new street/hand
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
  v_next_solo_hands integer;
  v_next_finish_reason text;
  v_next_raise_count integer;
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

  if v_room.status <> 'playing' and v_next_status = 'playing' then
    update public.players
    set
      consecutive_timeouts = 0,
      is_sitting_out = false,
      has_left = false
    where room_id = p_room_id;
    v_next_solo_hands := 0;
    v_next_finish_reason := null;
    v_next_raise_count := 0;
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
