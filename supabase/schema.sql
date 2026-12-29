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

  -- Find lowest available seat index in 0..7
  select s.seat into v_seat
  from generate_series(0, 7) as s(seat)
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
  v_room public.rooms%rowtype;
  v_new_version integer;
  v_next_hand_number integer;
  v_next_status text;
  v_elem jsonb;
begin
  if (select auth.uid()) is null then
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

  v_new_version := v_room.version + 1;
  v_next_hand_number := coalesce((p_room_patch->>'hand_number')::integer, v_room.hand_number);
  v_next_status := coalesce(p_room_patch->>'status', v_room.status);

  update public.rooms
  set
    status = v_next_status,
    hand_number = v_next_hand_number,
    street = coalesce(p_room_patch->>'street', street),
    pot = coalesce((p_room_patch->>'pot')::integer, pot),
    current_bet = coalesce((p_room_patch->>'current_bet')::integer, current_bet),
    min_raise = coalesce((p_room_patch->>'min_raise')::integer, min_raise),
    dealer_seat = coalesce((p_room_patch->>'dealer_seat')::integer, dealer_seat),
    current_turn_seat = case
      when p_room_patch ? 'current_turn_seat' then
        case when p_room_patch->>'current_turn_seat' is null then null else (p_room_patch->>'current_turn_seat')::integer end
      else current_turn_seat
    end,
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
    version = v_new_version,
    updated_at = now()
  where id = p_room_id;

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
  v_elim record;
  v_idx integer := 0;
  v_prev_start_chips integer := null;
  v_prev_rank integer := null;
  v_assigned_rank integer;
  v_next_status text;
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
  else
    v_next_status := 'playing';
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
    last_action_text = coalesce(nullif(p_result_json->>'summaryText', ''), last_action_text),
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  return p_result_json;
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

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
end $$;
