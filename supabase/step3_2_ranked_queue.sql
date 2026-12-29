-- ============================================================================
-- Step 3-2: Public 6-Player Fixed Ranked Matchmaking Queue (6-Max)
--           + Mandatory 25s Online Turn Timer & 6-Max Online Cap
--           + Active Ranked Room Rejoin Guard
--           + Duplicate Betting Action Server Guards
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (Step 3-1 TKO 패치 이후 실행; 중복 실행해도 안전합니다.)
-- (player_profiles 및 settle_online_hand의 Zero-Trust 잠금은 그대로 유지됩니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions: rooms.is_ranked + Mandatory 25s Online Timer Trigger
-- ----------------------------------------------------------------------------

alter table public.rooms
  add column if not exists is_ranked boolean not null default false;

create index if not exists idx_rooms_ranked_status
  on public.rooms(is_ranked, status)
  where is_ranked = true;

-- Enforce: online rooms ALWAYS use 25s turn timer; offline rooms ALWAYS stay untimed & unranked
create or replace function private.enforce_room_mode_defaults()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.game_mode = 'online' then
    new.turn_timer_seconds := 25;
  else
    new.turn_timer_seconds := null;
    new.turn_deadline_at := null;
    new.is_ranked := false;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_enforce_room_mode_defaults on public.rooms;
create trigger trg_enforce_room_mode_defaults
  before insert on public.rooms
  for each row
  execute function private.enforce_room_mode_defaults();

-- ----------------------------------------------------------------------------
-- 2. Enforce 6-Max Cap for Online Rooms (Offline Mode Preserves 8-Player Cap)
-- ----------------------------------------------------------------------------

create or replace function public.join_room_by_code(
  p_code text,
  p_nickname text
)
returns public.players
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room public.rooms%rowtype;
  v_existing public.players%rowtype;
  v_max_seat integer;
  v_seat integer;
  v_player public.players%rowtype;
  v_clean_code text := upper(trim(p_code));
  v_clean_nick text := trim(p_nickname);
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if char_length(v_clean_nick) < 1 or char_length(v_clean_nick) > 20 then
    raise exception 'INVALID_NICKNAME';
  end if;

  select * into v_room
  from public.rooms
  where upper(trim(code)) = v_clean_code;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  -- Serialize simultaneous joins to the same room without requiring UPDATE RLS on public.rooms
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_room.id::text));

  -- If already seated in this room, return existing record (supports 1-sec reconnect)
  select * into v_existing
  from public.players
  where room_id = v_room.id and user_id = v_uid;

  if found then
    if v_room.status = 'waiting' and v_existing.nickname <> v_clean_nick then
      update public.players
      set nickname = v_clean_nick
      where id = v_existing.id
      returning * into v_existing;
    end if;
    return v_existing;
  end if;

  if v_room.status <> 'waiting' then
    raise exception 'ROOM_ALREADY_STARTED';
  end if;

  -- Online rooms are unified to 6-Max (seats 0..5); Offline rooms keep 8-player support (seats 0..7)
  v_max_seat := case when v_room.game_mode = 'online' then 5 else 7 end;

  select s.seat into v_seat
  from generate_series(0, v_max_seat) as s(seat)
  where not exists (
    select 1
    from public.players p
    where p.room_id = v_room.id and p.seat_index = s.seat
  )
  order by s.seat asc
  limit 1;

  if v_seat is null then
    raise exception 'ROOM_FULL';
  end if;

  insert into public.players (
    room_id,
    user_id,
    nickname,
    seat_index,
    chips,
    hand_start_chips
  )
  values (
    v_room.id,
    v_uid,
    v_clean_nick,
    v_seat,
    1000,
    1000
  )
  returning * into v_player;

  return v_player;
end;
$$;

grant execute on function public.join_room_by_code(text, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. public.ranked_queue Table + Strict RLS (Client Writes 100% Blocked)
-- ----------------------------------------------------------------------------

create table if not exists public.ranked_queue (
  user_id uuid primary key references auth.users(id) on delete cascade,
  nickname text not null check (char_length(trim(nickname)) between 1 and 20),
  lp integer not null default 1000 check (lp >= 0),
  status text not null default 'waiting' check (status in ('waiting', 'matched')),
  matched_room_id uuid null references public.rooms(id) on delete set null,
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists idx_ranked_queue_waiting_joined
  on public.ranked_queue(joined_at asc)
  where status = 'waiting';

alter table public.ranked_queue enable row level security;

-- Authenticated can ONLY SELECT their own row (for Realtime match detection);
-- Direct INSERT / UPDATE / DELETE are completely blocked.
revoke all on table public.ranked_queue from public, anon, authenticated;
grant select on table public.ranked_queue to authenticated;
grant select, insert, update, delete on table public.ranked_queue to service_role;

drop policy if exists "Users can view own ranked queue row" on public.ranked_queue;
create policy "Users can view own ranked queue row"
  on public.ranked_queue
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

alter table public.ranked_queue replica identity full;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'ranked_queue'
  ) then
    alter publication supabase_realtime add table public.ranked_queue;
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 4. Active Ranked Room Guard & Rejoin RPCs (Prevents Abandon + Re-Queue)
-- ----------------------------------------------------------------------------

create or replace function public.get_active_ranked_room()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_row record;
begin
  if v_uid is null then
    return jsonb_build_object(
      'has_active_room', false,
      'room_id', null,
      'room_code', null
    );
  end if;

  select
    r.id as room_id,
    r.code as room_code,
    r.status as room_status,
    p.is_sitting_out,
    p.has_left,
    p.nickname
  into v_row
  from public.players p
  join public.rooms r on r.id = p.room_id
  where p.user_id = v_uid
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
  order by r.updated_at desc
  limit 1;

  if not found then
    return jsonb_build_object(
      'has_active_room', false,
      'room_id', null,
      'room_code', null
    );
  end if;

  return jsonb_build_object(
    'has_active_room', true,
    'room_id', v_row.room_id,
    'room_code', v_row.room_code,
    'room_status', v_row.room_status,
    'is_sitting_out', v_row.is_sitting_out,
    'has_left', v_row.has_left,
    'nickname', v_row.nickname
  );
end;
$$;

revoke all on function public.get_active_ranked_room() from public, anon;
grant execute on function public.get_active_ranked_room() to authenticated;

create or replace function public.rejoin_ranked_room(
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
  v_host_user_id uuid;
  v_host_inactive boolean := false;
  v_active_count integer := 0;
  v_next_solo_hands integer;
  v_next_deadline timestamptz;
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

  if not v_room.is_ranked then
    raise exception 'NOT_RANKED_ROOM';
  end if;

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
  for update;

  if not found then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  if v_room.status = 'finished' then
    return jsonb_build_object(
      'rejoined', false,
      'reason', 'ROOM_FINISHED',
      'room_id', v_room.id,
      'room_code', v_room.code
    );
  end if;

  -- Restore returning player cleanly (clears has_left, is_sitting_out, consecutive_timeouts)
  update public.players
  set
    has_left = false,
    is_sitting_out = false,
    consecutive_timeouts = 0
  where id = v_player.id
  returning * into v_player;

  v_host_user_id := v_room.host_user_id;
  if not v_player.is_eliminated then
    select (p.is_sitting_out or p.has_left or p.is_eliminated)
    into v_host_inactive
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_room.host_user_id;

    if not found or coalesce(v_host_inactive, true) then
      v_host_user_id := v_uid;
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

  v_next_deadline := v_room.turn_deadline_at;
  if v_room.status = 'playing'
    and v_room.street <> 'showdown'
    and v_room.current_turn_seat = v_player.seat_index
    and not v_player.is_eliminated
    and not v_player.is_folded
    and not v_player.is_all_in then
    v_next_deadline := now() + make_interval(secs => coalesce(v_room.turn_timer_seconds, 25));
  end if;

  update public.rooms
  set
    host_user_id = v_host_user_id,
    solo_active_hands = v_next_solo_hands,
    turn_deadline_at = v_next_deadline,
    last_action_text = v_player.nickname || '님이 랭크 게임에 복귀했습니다.',
    updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'rejoined', true,
    'room_id', v_room.id,
    'room_code', v_room.code,
    'nickname', v_player.nickname
  );
end;
$$;

revoke all on function public.rejoin_ranked_room(uuid) from public, anon;
grant execute on function public.rejoin_ranked_room(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Strict 6-Player Fixed Ranked Matchmaking Engine (Internal Helper)
--    - Serialized with pg_advisory_xact_lock to guarantee zero duplicate matches
--    - Cleans up ghosts (last_seen_at < now() - 20s)
--    - >= 6 waiting -> immediately selects oldest 6 players (NEVER starts with <= 5!)
--    - Atomically creates ranked online room (25s timer), seats 6 players randomly (0..5),
--      starts Hand #1 (SB=5, BB=10, UTG=seat 3), shuffles 52-card deck & deals hole cards!
-- ----------------------------------------------------------------------------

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
  -- Serialize all concurrent matchmaking attempts transaction-wide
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

  -- Strict 6-player fixed threshold (NEVER starts with 5 or fewer players)
  if v_waiting_count < 6 then
    return jsonb_build_object(
      'matched', false,
      'waiting_count', v_waiting_count
    );
  end if;

  -- Select oldest 6 players by joined_at ASC, then randomize their seat order (0..5)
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

  -- Generate unique 6-character room code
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
    1
  )
  returning id into v_room_id;

  -- Seat 6 players (0..5) and post Hand #1 blinds (Seat 1 = SB 5, Seat 2 = BB 10)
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
      has_left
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
      false
    );
  end loop;

  -- Server-side unbiased 52-card shuffle & hole card dealing for Hand #1
  -- (6 players x 2 cards = 12 dealt, 40 remaining in hand_decks)
  select array_agg(r || s order by gen_random_uuid())
  into v_deck
  from unnest(array['2','3','4','5','6','7','8','9','T','J','Q','K','A']) as r
  cross join unnest(array['s','h','d','c']) as s;

  v_pos := 1;
  for v_i in 1..6 loop
    insert into public.player_hole_cards (
      room_id,
      hand_number,
      user_id,
      cards,
      is_revealed
    )
    values (
      v_room_id,
      1,
      v_selected_uids[v_i],
      array[v_deck[v_pos], v_deck[v_pos + 1]],
      false
    )
    on conflict (room_id, hand_number, user_id) do nothing;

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

  -- Mark matched 6 players in ranked_queue so Realtime + heartbeat notify them within < 1s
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

-- Internal helper ONLY: never callable directly from clients
revoke all on function public.try_match_ranked_queue() from public, anon, authenticated;
grant execute on function public.try_match_ranked_queue() to service_role;

-- ----------------------------------------------------------------------------
-- 6. Client Queue RPCs: join_ranked_queue / heartbeat_ranked_queue / leave_ranked_queue
-- ----------------------------------------------------------------------------

create or replace function public.join_ranked_queue(
  p_nickname text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_active jsonb;
  v_clean_nick text := left(trim(coalesce(p_nickname, '')), 20);
  v_profile public.player_profiles%rowtype;
  v_my_row public.ranked_queue%rowtype;
  v_room_code text := null;
  v_active_count integer := 0;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  -- Block queueing if caller still belongs to an unfinished ranked match as a non-eliminated player
  v_active := public.get_active_ranked_room();
  if coalesce((v_active->>'has_active_room')::boolean, false) then
    return jsonb_build_object(
      'status', 'ACTIVE_RANKED_ROOM',
      'room_id', v_active->>'room_id',
      'room_code', v_active->>'room_code'
    );
  end if;

  -- Authoritative server lookup of nickname & LP from public.player_profiles (NEVER trust client LP)
  select * into v_profile
  from public.player_profiles
  where user_id = v_uid;

  if not found then
    if char_length(v_clean_nick) < 1 then
      raise exception 'INVALID_NICKNAME';
    end if;

    insert into public.player_profiles (user_id, nickname, lp)
    values (v_uid, v_clean_nick, 1000)
    on conflict (user_id) do update
      set
        nickname = excluded.nickname,
        updated_at = now()
    returning * into v_profile;
  elsif char_length(v_clean_nick) >= 1 and v_profile.nickname <> v_clean_nick then
    update public.player_profiles
    set
      nickname = v_clean_nick,
      updated_at = now()
    where user_id = v_uid
    returning * into v_profile;
  end if;

  -- Serialize upsert + match check under the same advisory lock
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('holdem_ranked_queue_match'));

  insert into public.ranked_queue (
    user_id,
    nickname,
    lp,
    status,
    matched_room_id,
    joined_at,
    last_seen_at
  )
  values (
    v_uid,
    v_profile.nickname,
    v_profile.lp,
    'waiting',
    null,
    now(),
    now()
  )
  on conflict (user_id) do update
    set
      nickname = excluded.nickname,
      lp = excluded.lp,
      status = 'waiting',
      matched_room_id = null,
      joined_at = now(),
      last_seen_at = now();

  perform public.try_match_ranked_queue();

  select * into v_my_row
  from public.ranked_queue
  where user_id = v_uid;

  select count(*)
  into v_active_count
  from public.ranked_queue
  where status = 'waiting';

  if v_my_row.user_id is not null and v_my_row.status = 'matched' and v_my_row.matched_room_id is not null then
    select code into v_room_code
    from public.rooms
    where id = v_my_row.matched_room_id;

    return jsonb_build_object(
      'status', 'matched',
      'active_count', v_active_count,
      'matched_room_id', v_my_row.matched_room_id,
      'matched_room_code', v_room_code,
      'wait_seconds', greatest(0, floor(extract(epoch from (now() - v_my_row.joined_at)))::integer)
    );
  end if;

  return jsonb_build_object(
    'status', coalesce(v_my_row.status, 'not_in_queue'),
    'active_count', v_active_count,
    'matched_room_id', null,
    'matched_room_code', null,
    'wait_seconds', case when v_my_row.joined_at is not null then greatest(0, floor(extract(epoch from (now() - v_my_row.joined_at)))::integer) else 0 end
  );
end;
$$;

revoke all on function public.join_ranked_queue(text) from public, anon;
grant execute on function public.join_ranked_queue(text) to authenticated;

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
  v_active_count integer := 0;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('holdem_ranked_queue_match'));

  -- Refresh caller's heartbeat if currently waiting
  update public.ranked_queue
  set last_seen_at = now()
  where user_id = v_uid
    and status = 'waiting';

  -- Evict stale ghost entries (> 20s) and attempt strict 6-player match
  perform public.try_match_ranked_queue();

  select * into v_my_row
  from public.ranked_queue
  where user_id = v_uid;

  select count(*)
  into v_active_count
  from public.ranked_queue
  where status = 'waiting';

  if v_my_row.user_id is null then
    return jsonb_build_object(
      'status', 'not_in_queue',
      'active_count', v_active_count,
      'matched_room_id', null,
      'matched_room_code', null,
      'wait_seconds', 0
    );
  end if;

  if v_my_row.status = 'matched' and v_my_row.matched_room_id is not null then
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

    return jsonb_build_object(
      'status', 'not_in_queue',
      'active_count', v_active_count,
      'matched_room_id', null,
      'matched_room_code', null,
      'wait_seconds', 0
    );
  end if;

  return jsonb_build_object(
    'status', v_my_row.status,
    'active_count', v_active_count,
    'matched_room_id', null,
    'matched_room_code', null,
    'wait_seconds', greatest(0, floor(extract(epoch from (now() - v_my_row.joined_at)))::integer)
  );
end;
$$;

revoke all on function public.heartbeat_ranked_queue() from public, anon;
grant execute on function public.heartbeat_ranked_queue() to authenticated;

create or replace function public.leave_ranked_queue()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_my_row public.ranked_queue%rowtype;
  v_room public.rooms%rowtype;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('holdem_ranked_queue_match'));

  select * into v_my_row
  from public.ranked_queue
  where user_id = v_uid;

  if not found then
    return jsonb_build_object('cancelled', true, 'status', 'not_in_queue');
  end if;

  -- If already matched in the same instant, return the matched room so user doesn't abandon it
  if v_my_row.status = 'matched' and v_my_row.matched_room_id is not null then
    select * into v_room
    from public.rooms
    where id = v_my_row.matched_room_id;

    if found and v_room.status in ('waiting', 'playing') then
      return jsonb_build_object(
        'cancelled', false,
        'status', 'matched',
        'matched_room_id', v_room.id,
        'matched_room_code', v_room.code
      );
    end if;
  end if;

  delete from public.ranked_queue
  where user_id = v_uid
    and status = 'waiting';

  return jsonb_build_object('cancelled', true, 'status', 'not_in_queue');
end;
$$;

revoke all on function public.leave_ranked_queue() from public, anon;
grant execute on function public.leave_ranked_queue() to authenticated;

-- ----------------------------------------------------------------------------
-- 7. Strengthen commit_game_state with Duplicate-Action / Stale-Street Guards
--    - Keeps exact 4-arg signature (zero overload ambiguity / full compatibility)
--    - Verifies optional _expected_hand_number, _expected_street, _require_my_turn
--      from p_room_patch under FOR UPDATE lock to block lag-induced double-taps
-- ----------------------------------------------------------------------------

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
  v_next_turn_seat integer;
  v_next_turn_sitting_out boolean := false;
  v_next_deadline timestamptz := null;
  v_active_count integer := 0;
  v_next_solo_hands integer;
  v_next_finish_reason text;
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

  -- Duplicate-action & lag double-tap guards (hand_number, street, active turn verification)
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

  if v_room.status <> 'playing' and v_next_status = 'playing' then
    update public.players
    set
      consecutive_timeouts = 0,
      is_sitting_out = false,
      has_left = false
    where room_id = p_room_id;
    v_next_solo_hands := 0;
    v_next_finish_reason := null;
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

  -- Server-controlled turn deadline calculation (online mode ONLY; always 25s unless Sit-Out 2s)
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
    current_bet = coalesce((p_room_patch->>'current_bet')::integer, current_bet),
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
