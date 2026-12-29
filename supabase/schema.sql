-- ============================================================================
-- Offline Texas Hold'em Betting Board — Supabase Schema
-- ============================================================================
-- 1. Supabase Dashboard > Authentication > Providers > Anonymous Sign-Ins 활성화
-- 2. 이 파일 전체를 Supabase SQL Editor에 복사해 실행하세요.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (char_length(code) = 6),
  host_user_id uuid not null,
  game_mode text not null default 'offline' check (game_mode in ('offline', 'online')),
  is_ranked boolean not null default false,
  status text not null default 'waiting' check (status in ('waiting', 'playing', 'finished')),
  hand_number integer not null default 0 check (hand_number >= 0),
  street text not null default 'preflop' check (street in ('preflop', 'flop', 'turn', 'river', 'showdown')),
  pot integer not null default 0 check (pot >= 0),
  current_bet integer not null default 0 check (current_bet >= 0),
  min_raise integer not null default 10 check (min_raise >= 0),
  dealer_seat integer not null default 0 check (dealer_seat between 0 and 7),
  current_turn_seat integer check (current_turn_seat is null or (current_turn_seat between 0 and 7)),
  last_aggressor_seat integer check (last_aggressor_seat is null or (last_aggressor_seat between 0 and 7)),
  last_action_text text not null default '',
  community_cards text[] not null default '{}'::text[],
  turn_timer_seconds integer null check (turn_timer_seconds is null or turn_timer_seconds between 5 and 120),
  turn_deadline_at timestamptz null,
  solo_active_hands integer not null default 0 check (solo_active_hands >= 0),
  finish_reason text null check (finish_reason is null or finish_reason in ('normal', 'forfeit_leave', 'forfeit_afk', 'all_inactive')),
  lp_settled boolean not null default false,
  lp_settled_at timestamptz null,
  version integer not null default 0 check (version >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null,
  nickname text not null check (char_length(trim(nickname)) between 1 and 20),
  seat_index integer not null check (seat_index between 0 and 7),
  chips integer not null default 1000 check (chips >= 0),
  hand_start_chips integer not null default 1000 check (hand_start_chips >= 0),
  current_bet integer not null default 0 check (current_bet >= 0),
  total_hand_bet integer not null default 0 check (total_hand_bet >= 0),
  is_folded boolean not null default false,
  is_all_in boolean not null default false,
  has_acted boolean not null default false,
  is_eliminated boolean not null default false,
  finish_rank integer check (finish_rank is null or finish_rank >= 1),
  consecutive_timeouts integer not null default 0 check (consecutive_timeouts >= 0),
  is_sitting_out boolean not null default false,
  has_left boolean not null default false,
  lp_before integer null check (lp_before is null or lp_before >= 0),
  lp_delta integer null,
  lp_after integer null check (lp_after is null or lp_after >= 0),
  joined_at timestamptz not null default now(),
  unique (room_id, seat_index),
  unique (room_id, user_id)
);

-- Indexes for query & RLS performance
create index if not exists idx_players_room_id on public.players(room_id);
create index if not exists idx_players_user_id on public.players(user_id);
create index if not exists idx_rooms_code on public.rooms(code);

-- ----------------------------------------------------------------------------
-- 2. Private Helper (avoids RLS self-recursion on public.players)
-- ----------------------------------------------------------------------------

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create or replace function private.is_room_member(target_room_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.players p
    where p.room_id = target_room_id
      and p.user_id = (select auth.uid())
  );
$$;

revoke all on function private.is_room_member(uuid) from public;
grant execute on function private.is_room_member(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Row Level Security (RLS)
-- ----------------------------------------------------------------------------

alter table public.rooms enable row level security;
alter table public.players enable row level security;

-- Explicit grants for Data API (safe because RLS is enabled)
grant usage on schema public to authenticated, service_role;
grant select, insert, update, delete on public.rooms to authenticated, service_role;
grant select, insert, update, delete on public.players to authenticated, service_role;

-- Rooms policies
drop policy if exists "Authenticated users can view rooms" on public.rooms;
create policy "Authenticated users can view rooms"
  on public.rooms
  for select
  to authenticated
  using (true);

drop policy if exists "Authenticated users can create rooms as host" on public.rooms;
create policy "Authenticated users can create rooms as host"
  on public.rooms
  for insert
  to authenticated
  with check ((select auth.uid()) = host_user_id);

drop policy if exists "Room members can update their room" on public.rooms;
create policy "Room members can update their room"
  on public.rooms
  for update
  to authenticated
  using (private.is_room_member(id) or (select auth.uid()) = host_user_id)
  with check (private.is_room_member(id) or (select auth.uid()) = host_user_id);

drop policy if exists "Host can delete waiting room" on public.rooms;
create policy "Host can delete waiting room"
  on public.rooms
  for delete
  to authenticated
  using ((select auth.uid()) = host_user_id);

-- Players policies
drop policy if exists "Authenticated users can view players" on public.players;
create policy "Authenticated users can view players"
  on public.players
  for select
  to authenticated
  using (true);

drop policy if exists "Users can insert themselves as player" on public.players;
create policy "Users can insert themselves as player"
  on public.players
  for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Room members can update players in their room" on public.players;
create policy "Room members can update players in their room"
  on public.players
  for update
  to authenticated
  using (private.is_room_member(room_id))
  with check (private.is_room_member(room_id));

drop policy if exists "Users can leave room before game starts" on public.players;
create policy "Users can leave room before game starts"
  on public.players
  for delete
  to authenticated
  using (
    (select auth.uid()) = user_id
    or exists (
      select 1
      from public.rooms r
      where r.id = room_id
        and r.host_user_id = (select auth.uid())
        and r.status = 'waiting'
    )
  );

-- ----------------------------------------------------------------------------
-- 4. Atomic RPCs (Concurrency-safe Join & Game State Commit)
-- ----------------------------------------------------------------------------

-- Atomically join a room by 6-char code and assign the lowest free seat (0..7)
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

-- Atomically commit room + all players state with optimistic version locking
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

-- ----------------------------------------------------------------------------
-- 5. Online Mode Private Tables & Server-Side Dealing RPCs (Step 2-1)
-- ----------------------------------------------------------------------------

create table if not exists public.hand_decks (
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null check (hand_number >= 1),
  deck text[] not null,
  created_at timestamptz not null default now(),
  primary key (room_id, hand_number)
);

alter table public.hand_decks enable row level security;
revoke all on table public.hand_decks from public, anon, authenticated;
grant select, insert, update, delete on table public.hand_decks to service_role;

create table if not exists public.player_hole_cards (
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null check (hand_number >= 1),
  user_id uuid not null,
  cards text[] not null check (cardinality(cards) = 2),
  is_revealed boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (room_id, hand_number, user_id)
);

create index if not exists idx_player_hole_cards_room_hand
  on public.player_hole_cards(room_id, hand_number);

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
      (select auth.uid()) = user_id
      or is_revealed = true
    )
    and private.is_room_member(room_id)
  );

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
    select user_id
    from public.players
    where room_id = p_room_id
      and is_eliminated = false
      and (chips > 0 or is_all_in = true or hand_start_chips > 0)
    order by seat_index asc
  loop
    insert into public.player_hole_cards (
      room_id,
      hand_number,
      user_id,
      cards,
      is_revealed
    )
    values (
      p_room_id,
      v_room.hand_number,
      v_player.user_id,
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

create or replace function public.deal_community_cards(
  p_room_id uuid,
  p_target_street text
)
returns text[]
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.rooms%rowtype;
  v_deck_row public.hand_decks%rowtype;
  v_current_cards text[];
  v_current_len integer;
  v_draw_count integer;
  v_deck_len integer;
  v_drawn text[];
  v_remaining text[];
  v_next_cards text[];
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

  if p_target_street not in ('flop', 'turn', 'river') then
    raise exception 'INVALID_TARGET_STREET';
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

  v_current_cards := coalesce(v_room.community_cards, '{}'::text[]);
  v_current_len := coalesce(cardinality(v_current_cards), 0);

  if p_target_street = 'flop' then
    if v_current_len <> 0 then
      return v_current_cards;
    end if;
    v_draw_count := 3;
  elsif p_target_street = 'turn' then
    if v_current_len <> 3 then
      return v_current_cards;
    end if;
    v_draw_count := 1;
  elsif p_target_street = 'river' then
    if v_current_len <> 4 then
      return v_current_cards;
    end if;
    v_draw_count := 1;
  end if;

  select * into v_deck_row
  from public.hand_decks
  where room_id = p_room_id
    and hand_number = v_room.hand_number
  for update;

  if not found then
    raise exception 'DECK_NOT_FOUND';
  end if;

  v_deck_len := coalesce(cardinality(v_deck_row.deck), 0);
  if v_deck_len < v_draw_count then
    raise exception 'INSUFFICIENT_DECK';
  end if;

  v_drawn := v_deck_row.deck[1:v_draw_count];
  if v_draw_count + 1 <= v_deck_len then
    v_remaining := v_deck_row.deck[(v_draw_count + 1):v_deck_len];
  else
    v_remaining := '{}'::text[];
  end if;

  update public.hand_decks
  set deck = v_remaining
  where room_id = p_room_id
    and hand_number = v_room.hand_number;

  v_next_cards := v_current_cards || v_drawn;

  update public.rooms
  set
    community_cards = v_next_cards,
    updated_at = now()
  where id = p_room_id;

  return v_next_cards;
end;
$$;

revoke all on function public.deal_community_cards(uuid, text) from public, anon;
grant execute on function public.deal_community_cards(uuid, text) to authenticated;

create table if not exists public.hand_settlements (
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null check (hand_number >= 1),
  settlement_type text not null check (settlement_type in ('fold_win', 'showdown')),
  result_json jsonb not null,
  created_at timestamptz not null default now(),
  primary key (room_id, hand_number)
);

alter table public.hand_settlements enable row level security;
revoke all on table public.hand_settlements from public, anon, authenticated;
grant select on table public.hand_settlements to authenticated;
grant select, insert, update, delete on table public.hand_settlements to service_role;

drop policy if exists "Room members can view hand settlements" on public.hand_settlements;
create policy "Room members can view hand settlements"
  on public.hand_settlements
  for select
  to authenticated
  using (private.is_room_member(room_id));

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

  if v_room.street <> 'showdown' then
    raise exception 'SHOWDOWN_NOT_REACHED';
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
    and p.user_id = hc.user_id
    and p.is_eliminated = false
    and p.is_folded = false
    and hc.is_revealed = false;

  get diagnostics v_updated_count = row_count;

  if v_updated_count > 0 then
    update public.rooms
    set updated_at = now()
    where id = p_room_id;
  end if;

  return true;
end;
$$;

revoke all on function public.reveal_showdown_cards(uuid) from public, anon;
grant execute on function public.reveal_showdown_cards(uuid) to authenticated;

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
  v_target_uid uuid;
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
      v_target_uid := v_entry.key::uuid;
    exception when others then
      raise exception 'INVALID_RETURN_PLAYER';
    end;

    if not exists (
      select 1
      from public.players
      where room_id = p_room_id
        and user_id = v_target_uid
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
    v_amount := ((v_entry.value#>>'{}')::numeric)::integer;
    if v_amount > 0 then
      update public.players
      set chips = chips + v_amount
      where room_id = p_room_id
        and user_id = v_entry.key::uuid;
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
    perform public.check_and_finalize_forfeit_victory(p_room_id);
  end if;

  return p_result_json;
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- ----------------------------------------------------------------------------
-- 5b. Step 3-1: Player Profiles (1,000 LP) + Server Turn Timer & Edge Cases
-- ----------------------------------------------------------------------------

create table if not exists public.player_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  nickname text not null check (char_length(trim(nickname)) between 1 and 20),
  lp integer not null default 1000 check (lp >= 0),
  games_played integer not null default 0 check (games_played >= 0),
  first_place_count integer not null default 0 check (first_place_count >= 0),
  top3_count integer not null default 0 check (top3_count >= 0),
  equipped_badge_id text null,
  nickname_updated_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_player_profiles_nickname_unique
  on public.player_profiles (lower(btrim(nickname)));

alter table public.player_profiles enable row level security;
revoke all on table public.player_profiles from public, anon, authenticated;
grant select on table public.player_profiles to authenticated;
grant select, insert, update, delete on table public.player_profiles to service_role;

drop policy if exists "Authenticated users can view player profiles" on public.player_profiles;
create policy "Authenticated users can view player profiles"
  on public.player_profiles
  for select
  to authenticated
  using (true);

create or replace function public.ensure_player_profile(
  p_nickname text
)
returns public.player_profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_clean_nick text := btrim(coalesce(p_nickname, ''));
  v_profile public.player_profiles%rowtype;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_profile
  from public.player_profiles
  where user_id = v_uid;

  if found then
    return v_profile;
  end if;

  if char_length(v_clean_nick) < 2
    or char_length(v_clean_nick) > 12
    or v_clean_nick ~ '[[:cntrl:]]'
    or regexp_replace(v_clean_nick, '[[:space:]]+', '', 'g') = '' then
    raise exception 'INVALID_NICKNAME';
  end if;

  begin
    insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
    values (v_uid, v_clean_nick, 1000, null)
    returning * into v_profile;
  exception
    when unique_violation then
      select * into v_profile
      from public.player_profiles
      where user_id = v_uid;

      if found then
        return v_profile;
      end if;

      raise exception 'DUPLICATE_NICKNAME';
  end;

  return v_profile;
end;
$$;

revoke all on function public.ensure_player_profile(text) from public, anon;
grant execute on function public.ensure_player_profile(text) to authenticated;

create or replace function public.update_nickname(
  p_nickname text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_clean text := btrim(coalesce(p_nickname, ''));
  v_profile public.player_profiles%rowtype;
  v_has_profile boolean := false;
  v_in_queue boolean := false;
  v_in_ranked_room boolean := false;
  v_in_friendly_room boolean := false;
  v_next_available_at timestamptz;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'AUTH_REQUIRED');
  end if;

  if char_length(v_clean) < 2
    or char_length(v_clean) > 12
    or v_clean ~ '[[:cntrl:]]'
    or regexp_replace(v_clean, '[[:space:]]+', '', 'g') = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_NICKNAME');
  end if;

  delete from public.ranked_queue
  where user_id = v_uid
    and status = 'waiting'
    and last_seen_at < v_now - interval '20 seconds';

  select exists (
    select 1
    from public.ranked_queue q
    where q.user_id = v_uid
      and q.status = 'waiting'
      and q.last_seen_at >= v_now - interval '20 seconds'
  ) into v_in_queue;

  if v_in_queue then
    return jsonb_build_object('ok', false, 'error', 'IN_ACTIVE_GAME');
  end if;

  select exists (
    select 1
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
  ) into v_in_ranked_room;

  if v_in_ranked_room then
    return jsonb_build_object('ok', false, 'error', 'IN_ACTIVE_GAME');
  end if;

  select exists (
    select 1
    from public.players p
    join public.rooms r on r.id = p.room_id
    where p.user_id = v_uid
      and r.is_ranked = false
      and r.status = 'playing'
      and p.has_left = false
      and p.is_sitting_out = false
      and p.is_eliminated = false
      and p.finish_rank is null
      and p.chips > 0
      and r.updated_at >= v_now - interval '10 minutes'
  ) into v_in_friendly_room;

  if v_in_friendly_room then
    return jsonb_build_object('ok', false, 'error', 'IN_ACTIVE_GAME');
  end if;

  select * into v_profile
  from public.player_profiles
  where user_id = v_uid
  for update;

  v_has_profile := found;

  if v_has_profile
    and v_profile.nickname_updated_at is not null
    and v_now < (v_profile.nickname_updated_at + interval '7 days') then
    v_next_available_at := v_profile.nickname_updated_at + interval '7 days';
    return jsonb_build_object(
      'ok', false,
      'error', 'COOLDOWN_ACTIVE',
      'next_available_at', v_next_available_at,
      'server_now', v_now
    );
  end if;

  if v_has_profile
    and v_profile.nickname_updated_at is not null
    and btrim(v_profile.nickname) = v_clean then
    return jsonb_build_object('ok', false, 'error', 'SAME_NICKNAME');
  end if;

  if exists (
    select 1
    from public.player_profiles pp
    where pp.user_id <> v_uid
      and lower(btrim(pp.nickname)) = lower(v_clean)
  ) then
    return jsonb_build_object('ok', false, 'error', 'DUPLICATE_NICKNAME');
  end if;

  begin
    if v_has_profile then
      update public.player_profiles
      set
        nickname = v_clean,
        nickname_updated_at = v_now,
        updated_at = v_now
      where user_id = v_uid
      returning * into v_profile;
    else
      insert into public.player_profiles (
        user_id,
        nickname,
        lp,
        nickname_updated_at,
        created_at,
        updated_at
      )
      values (
        v_uid,
        v_clean,
        1000,
        v_now,
        v_now,
        v_now
      )
      returning * into v_profile;
    end if;
  exception
    when unique_violation then
      return jsonb_build_object('ok', false, 'error', 'DUPLICATE_NICKNAME');
  end;

  return jsonb_build_object(
    'ok', true,
    'nickname', v_profile.nickname,
    'nickname_updated_at', v_profile.nickname_updated_at,
    'profile', to_jsonb(v_profile)
  );
end;
$$;

revoke all on function public.update_nickname(text) from public, anon;
grant execute on function public.update_nickname(text) to authenticated;

create or replace function public.get_server_time()
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select pg_catalog.now();
$$;

grant execute on function public.get_server_time() to authenticated, anon;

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
  v_lp_before integer;
  v_base_delta integer;
  v_lp_after integer;
  v_lp_delta integer;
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

  for v_missing in
    select p.user_id, p.nickname
    from public.players p
    where p.room_id = p_room_id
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

  perform 1
  from public.player_profiles pp
  where pp.user_id in (
    select p.user_id
    from public.players p
    where p.room_id = p_room_id
  )
  order by pp.user_id asc
  for update;

  for v_player in
    select
      p.id,
      p.user_id,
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
    select pp.lp
    into v_lp_before
    from public.player_profiles pp
    where pp.user_id = v_player.user_id;

    v_lp_before := coalesce(v_lp_before, 1000);
    v_base_delta := v_lp_table[least(greatest(v_player.resolved_rank, 1), array_length(v_lp_table, 1))];
    v_lp_after := greatest(0, v_lp_before + v_base_delta);
    v_lp_delta := v_lp_after - v_lp_before;

    update public.player_profiles
    set
      lp = v_lp_after,
      games_played = games_played + 1,
      first_place_count = first_place_count + case when v_player.resolved_rank = 1 then 1 else 0 end,
      top3_count = top3_count + case when v_player.resolved_rank <= 3 then 1 else 0 end,
      updated_at = now()
    where user_id = v_player.user_id;

    update public.players
    set
      finish_rank = v_player.resolved_rank,
      lp_before = v_lp_before,
      lp_delta = v_lp_delta,
      lp_after = v_lp_after
    where id = v_player.id;

    v_settled_count := v_settled_count + 1;
  end loop;

  update public.rooms
  set
    lp_settled = true,
    lp_settled_at = now(),
    updated_at = now()
  where id = p_room_id;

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
      host_user_id = v_winner.user_id,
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

  if v_actor.is_sitting_out then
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

  v_host_user_id := v_room.host_user_id;
  if (v_new_sitting_out and v_actor.user_id = v_room.host_user_id)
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
      and p.is_eliminated = false
      and p.is_sitting_out = false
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
      and p.is_eliminated = false
      and p.is_sitting_out = false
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
      and p.is_eliminated = false
      and p.is_sitting_out = false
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
  v_remaining_count integer;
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

  if v_room.status = 'waiting' then
    delete from public.players
    where id = v_player.id;

    select count(*)
    into v_remaining_count
    from public.players
    where room_id = p_room_id;

    if v_remaining_count = 0 then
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
-- 5c. Step 3-2: Public 6-Player Fixed Ranked Matchmaking Queue (6-Max)
-- ----------------------------------------------------------------------------

create index if not exists idx_rooms_ranked_status
  on public.rooms(is_ranked, status)
  where is_ranked = true;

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
revoke all on table public.ranked_queue from public, anon, authenticated;
grant select on table public.ranked_queue to authenticated;
grant select, insert, update, delete on table public.ranked_queue to service_role;

drop policy if exists "Users can view own ranked queue row" on public.ranked_queue;
create policy "Users can view own ranked queue row"
  on public.ranked_queue
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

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
  v_clean_nick text := btrim(coalesce(p_nickname, ''));
  v_profile public.player_profiles%rowtype;
  v_my_row public.ranked_queue%rowtype;
  v_room_code text := null;
  v_active_count integer := 0;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  v_active := public.get_active_ranked_room();
  if coalesce((v_active->>'has_active_room')::boolean, false) then
    return jsonb_build_object(
      'status', 'ACTIVE_RANKED_ROOM',
      'room_id', v_active->>'room_id',
      'room_code', v_active->>'room_code'
    );
  end if;

  select * into v_profile
  from public.player_profiles
  where user_id = v_uid;

  if not found then
    if char_length(v_clean_nick) < 2
      or char_length(v_clean_nick) > 12
      or v_clean_nick ~ '[[:cntrl:]]'
      or regexp_replace(v_clean_nick, '[[:space:]]+', '', 'g') = '' then
      raise exception 'INVALID_NICKNAME';
    end if;

    begin
      insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
      values (v_uid, v_clean_nick, 1000, null)
      returning * into v_profile;
    exception
      when unique_violation then
        select * into v_profile
        from public.player_profiles
        where user_id = v_uid;

        if not found then
          raise exception 'DUPLICATE_NICKNAME';
        end if;
    end;
  end if;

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

create or replace function private.cleanup_finished_room_cards()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'finished' and new.status = 'playing' then
    delete from public.hand_decks where room_id = new.id;
    delete from public.player_hole_cards where room_id = new.id;
    delete from public.hand_settlements where room_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_cleanup_finished_room_cards on public.rooms;
create trigger trg_cleanup_finished_room_cards
  after update of status on public.rooms
  for each row
  when (old.status = 'finished' and new.status = 'playing')
  execute function private.cleanup_finished_room_cards();

-- ----------------------------------------------------------------------------
-- 6. Realtime Publication
-- ----------------------------------------------------------------------------

alter table public.rooms replica identity full;
alter table public.players replica identity full;
alter table public.hand_settlements replica identity full;
alter table public.ranked_queue replica identity full;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'rooms'
  ) then
    alter publication supabase_realtime add table public.rooms;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'players'
  ) then
    alter publication supabase_realtime add table public.players;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'hand_settlements'
  ) then
    alter publication supabase_realtime add table public.hand_settlements;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'ranked_queue'
  ) then
    alter publication supabase_realtime add table public.ranked_queue;
  end if;
end $$;
