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
  finish_reason text null check (finish_reason is null or finish_reason in ('normal', 'forfeit_leave', 'forfeit_afk', 'all_inactive', 'humans_eliminated', 'humans_left')),
  street_raise_count integer not null default 0 check (street_raise_count >= 0),
  lp_settled boolean not null default false,
  lp_settled_at timestamptz null,
  version integer not null default 0 check (version >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid null,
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
  is_bot boolean not null default false,
  bot_style text null check (bot_style is null or bot_style in ('tight', 'balanced', 'aggressive')),
  lp_before integer null check (lp_before is null or lp_before >= 0),
  lp_delta integer null,
  lp_after integer null check (lp_after is null or lp_after >= 0),
  joined_at timestamptz not null default now(),
  unique (room_id, seat_index),
  constraint players_bot_user_id_check check (
    (is_bot = true and user_id is null)
    or (is_bot = false and user_id is not null)
  )
);

-- Indexes for query & RLS performance
create unique index if not exists idx_players_room_user_unique
  on public.players(room_id, user_id)
  where user_id is not null;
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
  player_id uuid not null references public.players(id) on delete cascade,
  user_id uuid null,
  cards text[] not null check (cardinality(cards) = 2),
  is_revealed boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (room_id, hand_number, player_id)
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
      (user_id is not null and (select auth.uid()) = user_id)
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

-- ----------------------------------------------------------------------------
-- 7. Step 3-4: Private Friendly Room AI Bots RPCs & Bot-Safe Overrides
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


-- ============================================================================
-- Step 3-4 Security Patch: Zero-Trust player_hole_cards RLS Reset & Rebuild
--   1) Dynamically DROP ALL existing policies on public.player_hole_cards
--      (prevents permissive OR policy leaks from any legacy/manual policy)
--   2) Ensure public.player_hole_cards is NEVER published via supabase_realtime
--   3) Single strict SELECT policy allowing ONLY current-hand rows:
--      - Caller's own human hole cards (players.is_bot = false AND user_id = auth.uid())
--      - Explicitly revealed (is_revealed = true) showdown/runout cards for the
--        room's CURRENT hand_number ONLY (strictly when street = 'showdown' or
--        status = 'finished', and caller is a human room member)
--   4) Bot / unrevealed cards (is_bot = true OR user_id IS NULL) are 100% blocked
--      for ALL clients (including host) until showdown/runout reveal
--   5) Harden deal_online_hand to guarantee fresh is_revealed = false inserts
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Remove player_hole_cards from Realtime Publication (Defense-in-Depth)
-- ----------------------------------------------------------------------------

do $$
begin
  if exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'player_hole_cards'
  ) then
    alter publication supabase_realtime drop table public.player_hole_cards;
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 2. Dynamically Drop ALL Existing Policies on public.player_hole_cards
-- ----------------------------------------------------------------------------

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'player_hole_cards'
  loop
    execute format('drop policy if exists %I on public.player_hole_cards;', v_pol.policyname);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Lock Down Table Privileges & Build Single Zero-Trust SELECT Policy
-- ----------------------------------------------------------------------------

alter table public.player_hole_cards enable row level security;

-- Block ALL direct INSERT / UPDATE / DELETE from clients (server RPC / service_role only)
revoke all on table public.player_hole_cards from public, anon, authenticated;
grant select on table public.player_hole_cards to authenticated;
grant select, insert, update, delete on table public.player_hole_cards to service_role;

-- Internal RLS predicate in private schema:
--   Requires hc.hand_number = rooms.hand_number (blocks ALL historical hand accumulation!)
--   Condition A: Caller's OWN human player card (is_bot = false AND user_id = auth.uid())
--   Condition B: Explicitly revealed (is_revealed IS TRUE) showdown/runout card for the
--                CURRENT hand while room is in showdown/finished AND caller is a human member
create or replace function private.can_select_hole_card(
  p_room_id uuid,
  p_hand_number integer,
  p_player_id uuid,
  p_user_id uuid,
  p_is_revealed boolean
)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.rooms r
    where r.id = p_room_id
      and r.hand_number = p_hand_number
      and r.status in ('playing', 'finished')
  )
  and (
    -- 1. Own private hole cards (strictly non-bot human owned by auth.uid())
    (
      p_user_id is not null
      and p_user_id = (select auth.uid())
      and exists (
        select 1
        from public.players p
        where p.id = p_player_id
          and p.room_id = p_room_id
          and p.is_bot = false
          and p.user_id = (select auth.uid())
      )
    )
    or
    -- 2. Showdown / All-in runout revealed cards (current hand ONLY, never mid-hand)
    (
      p_is_revealed is true
      and exists (
        select 1
        from public.rooms r
        where r.id = p_room_id
          and r.hand_number = p_hand_number
          and (r.street = 'showdown' or r.status = 'finished')
      )
      and exists (
        select 1
        from public.players me
        where me.room_id = p_room_id
          and me.is_bot = false
          and me.user_id = (select auth.uid())
      )
    )
  );
$$;

revoke all on function private.can_select_hole_card(uuid, integer, uuid, uuid, boolean)
  from public, anon;
grant execute on function private.can_select_hole_card(uuid, integer, uuid, uuid, boolean)
  to authenticated;

create policy "Zero-Trust current-hand own or showdown revealed hole cards only"
  on public.player_hole_cards
  for select
  to authenticated
  using (
    private.can_select_hole_card(room_id, hand_number, player_id, user_id, is_revealed)
  );

-- ----------------------------------------------------------------------------
-- 4. Harden deal_online_hand: Always Deal Fresh Cards with is_revealed = false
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

  if v_room.game_mode <> 'online' then
    raise exception 'NOT_ONLINE_MODE';
  end if;

  if v_room.status <> 'playing' or v_room.hand_number < 1 then
    raise exception 'HAND_NOT_ACTIVE';
  end if;

  -- Idempotency: if deck already exists for this hand, never overwrite
  if exists (
    select 1
    from public.hand_decks
    where room_id = p_room_id
      and hand_number = v_room.hand_number
  ) then
    return false;
  end if;

  -- Clear any stray stale rows for this hand_number (e.g. partial restart safety)
  delete from public.player_hole_cards
  where room_id = p_room_id
    and hand_number = v_room.hand_number;

  -- Unbiased CSPRNG 52-card shuffle
  select array_agg(r || s order by gen_random_uuid())
  into v_deck
  from unnest(array['2','3','4','5','6','7','8','9','T','J','Q','K','A']) as r
  cross join unnest(array['s','h','d','c']) as s;

  -- Deal strictly unrevealed (is_revealed = false) hole cards to all surviving humans & bots
  for v_player in
    select id as player_id, user_id, is_bot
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
      case when v_player.is_bot then null else v_player.user_id end,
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



-- ============================================================================
-- Step 3-5 FINAL: Official Top 100 Leaderboard, Zero-Trust 18 Official Badges
--                 (with Cumulative Count Sync & Sealed room_match_stats),
--                 Weekly Top 100 Settlement & Daily 1st-Place AI God-Eye Ticket
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- Zero-Trust 원칙:
--   1. 공식 랭크전(is_ranked = true AND game_mode = 'online') 전용.
--      친선전(is_ranked = false), AI 봇, 오프라인 칩보드에는 일절 영향 없음.
--   2. 매치 진행 중 모든 핸드 통계/비공개 패 판정(블러핑 장인·히어로 폴드 등)은
--      클라이언트가 절대 SELECT/쓰기할 수 없는 서버 전용 테이블
--      `public.room_match_stats` 및 `public.hand_action_events`에만 임시 누적하고,
--      매치가 최종 종료될 때 `user_badge_progress` & `user_badges.metadata.count`로 일괄 반영.
--   3. `user_badges` / `user_badge_progress` / `player_profiles` 클라이언트 직접 쓰기 전면 차단.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions: player_profiles, players, rooms
-- ----------------------------------------------------------------------------

-- 1A. public.player_profiles
alter table public.player_profiles
  add column if not exists equipped_badge_id text null;

alter table public.player_profiles
  add column if not exists current_win_streak integer not null default 0
  check (current_win_streak >= 0);

alter table public.player_profiles
  add column if not exists best_win_streak integer not null default 0
  check (best_win_streak >= 0);

alter table public.player_profiles
  add column if not exists god_eye_tickets integer not null default 0
  check (god_eye_tickets between 0 and 10);

alter table public.player_profiles
  add column if not exists last_first_win_reward_date date null;

-- Keep best_win_streak consistent if current_win_streak already had data
update public.player_profiles
set best_win_streak = greatest(best_win_streak, current_win_streak)
where best_win_streak < current_win_streak;

create index if not exists idx_player_profiles_leaderboard
  on public.player_profiles (lp desc, first_place_count desc, games_played desc, created_at asc)
  where games_played >= 10;

-- 1B. public.players: drop any draft match_stats column (must NEVER live on Realtime players table!)
--     Keep ONLY post-match final result snapshots written at status = 'finished'
alter table public.players
  drop column if exists match_stats;

alter table public.players
  add column if not exists newly_unlocked_badges text[] not null default '{}'::text[];

alter table public.players
  add column if not exists earned_god_eye_ticket boolean not null default false;

alter table public.players
  add column if not exists god_eye_ticket_capped boolean not null default false;

-- 1C. public.rooms: track pre-river all-in runout for accurate 'river_miracle' & 'official_badbeat'
alter table public.rooms
  add column if not exists all_in_before_river boolean not null default false;

-- Clean up superseded 16-badge draft function if it was previously created
drop function if exists public.apply_ranked_hand_badges(uuid, jsonb);

-- ----------------------------------------------------------------------------
-- 2. Sealed Server-Only Match Tracking Tables (ZERO client SELECT/write access!)
--    Prevents F12/Realtime reverse-engineering of opponents' folded private hands
-- ----------------------------------------------------------------------------

-- 2A. public.room_match_stats: temporary per-match stats & deferred hand badge counters
create table if not exists public.room_match_stats (
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references public.player_profiles(user_id) on delete cascade,
  stats jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

alter table public.room_match_stats enable row level security;

revoke all on table public.room_match_stats from public, anon, authenticated;
grant select, insert, update, delete on table public.room_match_stats to service_role;

-- Drop ANY policies on room_match_stats so NO client can ever SELECT/INSERT/UPDATE/DELETE
do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'room_match_stats'
  loop
    execute format('drop policy if exists %I on public.room_match_stats;', v_pol.policyname);
  end loop;
end $$;

-- 2B. public.hand_action_events: temporary Turn/River action log for bluff_master / hero_call / hero_fold
create table if not exists public.hand_action_events (
  id bigint generated always as identity primary key,
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null,
  street text not null check (street in ('turn', 'river')),
  actor_player_id uuid not null,
  action_type text not null check (action_type in ('bet_or_raise', 'call', 'fold')),
  amount integer not null default 0 check (amount >= 0),
  pot_before integer not null default 0 check (pot_before >= 0),
  facing_aggressor_player_id uuid null,
  is_forced boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_hand_action_events_room_hand
  on public.hand_action_events (room_id, hand_number, id);

alter table public.hand_action_events enable row level security;

revoke all on table public.hand_action_events from public, anon, authenticated;
grant select, insert, update, delete on table public.hand_action_events to service_role;

-- Drop ANY policies on hand_action_events so NO client can ever access it
do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'hand_action_events'
  loop
    execute format('drop policy if exists %I on public.hand_action_events;', v_pol.policyname);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Badge Tables & Zero-Trust RLS: public.user_badges, public.user_badge_progress
-- ----------------------------------------------------------------------------

create table if not exists public.user_badges (
  user_id uuid not null references public.player_profiles(user_id) on delete cascade,
  badge_id text not null,
  unlocked_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  primary key (user_id, badge_id)
);

create index if not exists idx_user_badges_badge_id
  on public.user_badges(badge_id);

alter table public.user_badges enable row level security;

-- Public SELECT for authenticated users (table seats, leaderboard, popover);
-- Direct INSERT / UPDATE / DELETE completely blocked for clients!
revoke all on table public.user_badges from public, anon, authenticated;
grant select on table public.user_badges to authenticated;
grant select, insert, update, delete on table public.user_badges to service_role;

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'user_badges'
  loop
    execute format('drop policy if exists %I on public.user_badges;', v_pol.policyname);
  end loop;
end $$;

create policy "Authenticated users can view unlocked badges"
  on public.user_badges
  for select
  to authenticated
  using (true);

create table if not exists public.user_badge_progress (
  user_id uuid not null references public.player_profiles(user_id) on delete cascade,
  badge_id text not null,
  current_value integer not null default 0 check (current_value >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, badge_id)
);

alter table public.user_badge_progress enable row level security;

-- Strictly own-row SELECT only; direct writes completely blocked for clients!
revoke all on table public.user_badge_progress from public, anon, authenticated;
grant select on table public.user_badge_progress to authenticated;
grant select, insert, update, delete on table public.user_badge_progress to service_role;

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'user_badge_progress'
  loop
    execute format('drop policy if exists %I on public.user_badge_progress;', v_pol.policyname);
  end loop;
end $$;

create policy "Users can view own badge progress only"
  on public.user_badge_progress
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Re-verify public.player_profiles client direct writes stay 100% blocked
alter table public.player_profiles enable row level security;
revoke all on table public.player_profiles from public, anon, authenticated;
grant select on table public.player_profiles to authenticated;
grant select, insert, update, delete on table public.player_profiles to service_role;

-- ----------------------------------------------------------------------------
-- 4. Safe Badge Equip RPC: public.equip_badge(p_badge_id text)
-- ----------------------------------------------------------------------------

create or replace function public.equip_badge(
  p_badge_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_clean_badge text := nullif(btrim(coalesce(p_badge_id, '')), '');
  v_badge public.user_badges%rowtype;
  v_expires_at timestamptz;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if not exists (
    select 1 from public.player_profiles where user_id = v_uid
  ) then
    raise exception 'PROFILE_NOT_FOUND';
  end if;

  -- Unequip when NULL/empty
  if v_clean_badge is null then
    update public.player_profiles
    set
      equipped_badge_id = null,
      updated_at = now()
    where user_id = v_uid;

    return jsonb_build_object(
      'ok', true,
      'equipped_badge_id', null
    );
  end if;

  -- Verify user actually owns this badge
  select * into v_badge
  from public.user_badges
  where user_id = v_uid
    and badge_id = v_clean_badge;

  if not found then
    raise exception 'BADGE_NOT_OWNED';
  end if;

  -- Weekly Top 100 badge requires active = true AND expires_at > now()
  if v_clean_badge = 'weekly_top_100' then
    if coalesce((v_badge.metadata->>'active')::boolean, false) <> true then
      raise exception 'WEEKLY_BADGE_EXPIRED';
    end if;

    begin
      v_expires_at := (v_badge.metadata->>'expires_at')::timestamptz;
    exception when others then
      v_expires_at := null;
    end;

    if v_expires_at is null or v_expires_at <= now() then
      update public.user_badges
      set metadata = jsonb_set(metadata, '{active}', 'false'::jsonb, true)
      where user_id = v_uid
        and badge_id = 'weekly_top_100';

      update public.player_profiles
      set
        equipped_badge_id = null,
        updated_at = now()
      where user_id = v_uid
        and equipped_badge_id = 'weekly_top_100';

      raise exception 'WEEKLY_BADGE_EXPIRED';
    end if;
  end if;

  update public.player_profiles
  set
    equipped_badge_id = v_clean_badge,
    updated_at = now()
  where user_id = v_uid;

  return jsonb_build_object(
    'ok', true,
    'equipped_badge_id', v_clean_badge
  );
end;
$$;

revoke all on function public.equip_badge(text) from public, anon;
grant execute on function public.equip_badge(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Internal Zero-Trust Badge Flush & Count Sync Helpers (NEVER client-callable)
--    - Continues accumulating user_badge_progress even AFTER unlocking
--    - Syncs user_badges.metadata.count on every match finish while preserving unlocked_at
-- ----------------------------------------------------------------------------

drop function if exists private.unlock_user_badge(uuid, text, jsonb);
drop function if exists private.increment_badge_progress(uuid, text, integer, integer);
drop function if exists private.set_badge_progress(uuid, text, integer, integer, boolean);

create or replace function private.apply_cumulative_badge(
  p_user_id uuid,
  p_badge_id text,
  p_delta integer,
  p_target integer,
  p_store_count boolean default true
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_new_val integer;
  v_already_owned boolean;
begin
  if p_user_id is null or p_badge_id is null or coalesce(p_delta, 0) <= 0 then
    return false;
  end if;

  insert into public.user_badge_progress (user_id, badge_id, current_value, updated_at)
  values (p_user_id, p_badge_id, p_delta, pg_catalog.now())
  on conflict (user_id, badge_id) do update
    set
      current_value = public.user_badge_progress.current_value + excluded.current_value,
      updated_at = pg_catalog.now()
  returning current_value into v_new_val;

  if v_new_val < p_target then
    return false;
  end if;

  select exists (
    select 1
    from public.user_badges
    where user_id = p_user_id
      and badge_id = p_badge_id
  ) into v_already_owned;

  if not v_already_owned then
    insert into public.user_badges (user_id, badge_id, unlocked_at, metadata)
    values (
      p_user_id,
      p_badge_id,
      pg_catalog.now(),
      case
        when p_store_count then jsonb_build_object('count', v_new_val)
        else '{}'::jsonb
      end
    )
    on conflict (user_id, badge_id) do update
      set metadata = case
        when p_store_count then jsonb_set(coalesce(public.user_badges.metadata, '{}'::jsonb), '{count}', to_jsonb(v_new_val), true)
        else public.user_badges.metadata
      end;
    return true;
  elsif p_store_count then
    update public.user_badges
    set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{count}', to_jsonb(v_new_val), true)
    where user_id = p_user_id
      and badge_id = p_badge_id;
  end if;

  return false;
end;
$$;

create or replace function private.sync_absolute_badge(
  p_user_id uuid,
  p_badge_id text,
  p_progress_value integer,
  p_count_value integer,
  p_target integer,
  p_store_count boolean default true
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_safe_progress integer := greatest(0, coalesce(p_progress_value, 0));
  v_safe_count integer := greatest(0, coalesce(p_count_value, 0));
  v_already_owned boolean;
begin
  if p_user_id is null or p_badge_id is null then
    return false;
  end if;

  insert into public.user_badge_progress (user_id, badge_id, current_value, updated_at)
  values (p_user_id, p_badge_id, v_safe_progress, pg_catalog.now())
  on conflict (user_id, badge_id) do update
    set
      current_value = excluded.current_value,
      updated_at = pg_catalog.now();

  if greatest(v_safe_progress, v_safe_count) < p_target then
    return false;
  end if;

  select exists (
    select 1
    from public.user_badges
    where user_id = p_user_id
      and badge_id = p_badge_id
  ) into v_already_owned;

  if not v_already_owned then
    insert into public.user_badges (user_id, badge_id, unlocked_at, metadata)
    values (
      p_user_id,
      p_badge_id,
      pg_catalog.now(),
      case
        when p_store_count then jsonb_build_object('count', v_safe_count)
        else '{}'::jsonb
      end
    )
    on conflict (user_id, badge_id) do update
      set metadata = case
        when p_store_count then jsonb_set(coalesce(public.user_badges.metadata, '{}'::jsonb), '{count}', to_jsonb(v_safe_count), true)
        else public.user_badges.metadata
      end;
    return true;
  elsif p_store_count then
    update public.user_badges
    set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{count}', to_jsonb(v_safe_count), true)
    where user_id = p_user_id
      and badge_id = p_badge_id;
  end if;

  return false;
end;
$$;

revoke all on function private.apply_cumulative_badge(uuid, text, integer, integer, boolean)
  from public, anon, authenticated;
revoke all on function private.sync_absolute_badge(uuid, text, integer, integer, integer, boolean)
  from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Real-Time Official Top 100 Leaderboard RPC: public.get_ranked_leaderboard()
--    - Real human profiles ONLY (AI bots never exist in player_profiles)
--    - Qualified: games_played >= 10
--    - Includes equipped_badge_metadata (with cumulative count & weekly labels)
-- ----------------------------------------------------------------------------

create or replace function public.get_ranked_leaderboard(
  p_limit integer default 100
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 100), 1), 100);
  v_entries jsonb;
  v_my_entry jsonb := null;
  v_my_profile public.player_profiles%rowtype;
  v_my_badge_meta jsonb := null;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  with ranked as (
    select
      row_number() over (
        order by
          pp.lp desc,
          pp.first_place_count desc,
          pp.games_played desc,
          pp.created_at asc
      )::integer as rank,
      pp.user_id,
      pp.nickname,
      pp.lp,
      pp.games_played as ranked_games_played,
      pp.first_place_count as ranked_wins,
      pp.top3_count,
      case
        when pp.equipped_badge_id = 'weekly_top_100'
          and (
            ub.badge_id is null
            or coalesce((ub.metadata->>'active')::boolean, false) <> true
            or (ub.metadata->>'expires_at')::timestamptz <= now()
          )
        then null
        else pp.equipped_badge_id
      end as equipped_badge_id,
      case
        when pp.equipped_badge_id = 'weekly_top_100'
          and (
            ub.badge_id is null
            or coalesce((ub.metadata->>'active')::boolean, false) <> true
            or (ub.metadata->>'expires_at')::timestamptz <= now()
          )
        then null
        else ub.metadata
      end as equipped_badge_metadata,
      ub.unlocked_at as equipped_badge_unlocked_at
    from public.player_profiles pp
    left join public.user_badges ub
      on ub.user_id = pp.user_id
     and ub.badge_id = pp.equipped_badge_id
    where pp.games_played >= 10
  )
  select
    coalesce(
      (
        select jsonb_agg(to_jsonb(r) order by r.rank asc)
        from (select * from ranked order by rank asc limit v_limit) r
      ),
      '[]'::jsonb
    ),
    (
      select to_jsonb(r)
      from ranked r
      where r.user_id = v_uid
      limit 1
    )
  into v_entries, v_my_entry;

  if v_my_entry is null then
    select * into v_my_profile
    from public.player_profiles
    where user_id = v_uid;

    if found then
      if v_my_profile.equipped_badge_id is not null then
        select metadata into v_my_badge_meta
        from public.user_badges
        where user_id = v_uid
          and badge_id = v_my_profile.equipped_badge_id;
      end if;

      v_my_entry := jsonb_build_object(
        'rank', null,
        'user_id', v_my_profile.user_id,
        'nickname', v_my_profile.nickname,
        'lp', v_my_profile.lp,
        'ranked_games_played', v_my_profile.games_played,
        'ranked_wins', v_my_profile.first_place_count,
        'top3_count', v_my_profile.top3_count,
        'equipped_badge_id', v_my_profile.equipped_badge_id,
        'equipped_badge_metadata', v_my_badge_meta
      );
    end if;
  end if;

  return jsonb_build_object(
    'entries', v_entries,
    'my_entry', v_my_entry,
    'server_now', now()
  );
end;
$$;

revoke all on function public.get_ranked_leaderboard(integer) from public, anon;
grant execute on function public.get_ranked_leaderboard(integer) to authenticated;

-- ----------------------------------------------------------------------------
-- 7. Weekly Top 100 Settlement Function: public.settle_weekly_top_100()
--    - Runs every Monday 00:00 KST (= Sunday 15:00 UTC, cron '0 15 * * 0')
--    - Qualified: real human profiles with games_played >= 10 AND lp >= 1100
--    - Korean standard Thursday-based week label ('YYYY년 M월 W주차' / 'M월 W주')
--    - Permanent Hall-of-Fame preservation (best_rank, best_week_label, total_weeks)
--    - Auto-deactivates & auto-unequips non-qualifiers
-- ----------------------------------------------------------------------------

create or replace function public.settle_weekly_top_100()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_kst_now timestamp := now() at time zone 'Asia/Seoul';
  v_monday date := date_trunc('week', v_kst_now)::date;
  v_prev_thursday date := v_monday - 4; -- Thursday of the completed Mon..Sun week
  v_year integer := extract(year from v_prev_thursday)::integer;
  v_month integer := extract(month from v_prev_thursday)::integer;
  v_week_num integer := ((extract(day from v_prev_thursday)::integer - 1) / 7) + 1;
  v_week_label_full text := v_year::text || '년 ' || v_month::text || '월 ' || v_week_num::text || '주차';
  v_week_label_short text := v_month::text || '월 ' || v_week_num::text || '주';
  v_expires_at timestamptz := ((v_monday + 7)::timestamp at time zone 'Asia/Seoul');
  v_expires_iso text := to_char(v_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_winner record;
  v_winner_uids uuid[] := '{}'::uuid[];
  v_existing_meta jsonb;
  v_prev_best_rank integer;
  v_prev_best_week text;
  v_prev_total_weeks integer;
  v_prev_week_full text;
  v_new_best_rank integer;
  v_new_best_week text;
  v_new_total_weeks integer;
  v_awarded_count integer := 0;
  v_expired_count integer := 0;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pocket_arena_weekly_top_100'));

  for v_winner in
    select
      pp.user_id,
      row_number() over (
        order by
          pp.lp desc,
          pp.first_place_count desc,
          pp.games_played desc,
          pp.created_at asc
      )::integer as rank
    from public.player_profiles pp
    where pp.games_played >= 10
      and pp.lp >= 1100
    order by rank asc
    limit 100
  loop
    v_winner_uids := array_append(v_winner_uids, v_winner.user_id);

    select metadata
    into v_existing_meta
    from public.user_badges
    where user_id = v_winner.user_id
      and badge_id = 'weekly_top_100'
    for update;

    v_prev_best_rank := nullif(v_existing_meta->>'best_rank', '')::integer;
    v_prev_best_week := nullif(v_existing_meta->>'best_week_label', '');
    v_prev_total_weeks := coalesce(nullif(v_existing_meta->>'total_weeks', '')::integer, 0);
    v_prev_week_full := nullif(v_existing_meta->>'week_label_full', '');

    v_new_best_rank := least(coalesce(v_prev_best_rank, v_winner.rank), v_winner.rank);
    v_new_best_week := case
      when v_prev_best_rank is null or v_winner.rank <= v_prev_best_rank then v_week_label_full
      else coalesce(v_prev_best_week, v_week_label_full)
    end;
    v_new_total_weeks := case
      when v_prev_week_full = v_week_label_full then greatest(v_prev_total_weeks, 1)
      else v_prev_total_weeks + 1
    end;

    insert into public.user_badges (user_id, badge_id, unlocked_at, metadata)
    values (
      v_winner.user_id,
      'weekly_top_100',
      now(),
      jsonb_build_object(
        'active', true,
        'week_label_short', v_week_label_short,
        'week_label_full', v_week_label_full,
        'rank', v_winner.rank,
        'expires_at', v_expires_iso,
        'best_rank', v_new_best_rank,
        'best_week_label', v_new_best_week,
        'total_weeks', v_new_total_weeks
      )
    )
    on conflict (user_id, badge_id) do update
      set
        unlocked_at = now(),
        metadata = excluded.metadata;

    v_awarded_count := v_awarded_count + 1;
  end loop;

  update public.user_badges
  set metadata = jsonb_set(metadata, '{active}', 'false'::jsonb, true)
  where badge_id = 'weekly_top_100'
    and coalesce((metadata->>'active')::boolean, false) = true
    and not (user_id = any(v_winner_uids));

  get diagnostics v_expired_count = row_count;

  update public.player_profiles
  set
    equipped_badge_id = null,
    updated_at = now()
  where equipped_badge_id = 'weekly_top_100'
    and not (user_id = any(v_winner_uids));

  return jsonb_build_object(
    'settled', true,
    'week_label_full', v_week_label_full,
    'week_label_short', v_week_label_short,
    'expires_at', v_expires_iso,
    'awarded_count', v_awarded_count,
    'expired_count', v_expired_count
  );
end;
$$;

revoke all on function public.settle_weekly_top_100() from public, anon, authenticated;
grant execute on function public.settle_weekly_top_100() to service_role;

-- Safe pg_cron registration (never fails if pg_cron extension is not yet enabled)
do $$
declare
  v_job record;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for v_job in
      select jobid from cron.job where jobname = 'pocket_arena_weekly_top_100'
    loop
      perform cron.unschedule(v_job.jobid);
    end loop;

    perform cron.schedule(
      'pocket_arena_weekly_top_100',
      '0 15 * * 0',
      'select public.settle_weekly_top_100();'
    );
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 8. Sealed Server-Only Per-Hand Stat Accumulator (service_role ONLY)
--    Writes strictly to public.room_match_stats (NEVER exposes mid-match counts!)
-- ----------------------------------------------------------------------------

create or replace function public.record_ranked_hand_stats(
  p_room_id uuid,
  p_hand_events jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.jwt() ->> 'role', current_setting('request.jwt.claim.role', true), '');
  v_room public.rooms%rowtype;
  v_evt record;
  v_player public.players%rowtype;
  v_uid uuid;
  v_cur jsonb;
  v_next jsonb;
  v_key text;
  v_delta integer;
  v_recorded integer := 0;
  v_counter_keys text[] := array[
    'hand_full_house',
    'bluff_master',
    'official_badbeat',
    'allin_winner_10',
    'hero_call',
    'hero_fold',
    'seven_two_curse',
    'river_miracle',
    'hand_quads',
    'royal_blood',
    'bust_kills'
  ];
begin
  if v_jwt_role <> 'service_role' then
    raise exception 'SERVICE_ROLE_ONLY';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id;

  if not found or v_room.is_ranked <> true or v_room.game_mode <> 'online' then
    return jsonb_build_object('recorded', 0, 'reason', 'NOT_RANKED_ROOM');
  end if;

  if p_hand_events is null or jsonb_typeof(p_hand_events) <> 'array' then
    return jsonb_build_object('recorded', 0);
  end if;

  for v_evt in select value from jsonb_array_elements(p_hand_events)
  loop
    select * into v_player
    from public.players
    where id = (v_evt.value->>'playerId')::uuid
      and room_id = p_room_id
      and is_bot = false
      and user_id is not null;

    if not found then
      continue;
    end if;

    v_uid := v_player.user_id;
    if not exists (select 1 from public.player_profiles where user_id = v_uid) then
      continue;
    end if;

    insert into public.room_match_stats (room_id, user_id, stats, updated_at)
    values (p_room_id, v_uid, '{}'::jsonb, now())
    on conflict (room_id, user_id) do nothing;

    select stats into v_cur
    from public.room_match_stats
    where room_id = p_room_id
      and user_id = v_uid
    for update;

    v_next := coalesce(v_cur, '{}'::jsonb);

    foreach v_key in array v_counter_keys
    loop
      v_delta := coalesce((v_evt.value->>v_key)::integer, 0);
      if v_delta > 0 then
        v_next := jsonb_set(
          v_next,
          array[v_key],
          to_jsonb(coalesce((v_next->>v_key)::integer, 0) + v_delta),
          true
        );
      end if;
    end loop;

    update public.room_match_stats
    set
      stats = v_next,
      updated_at = now()
    where room_id = p_room_id
      and user_id = v_uid;

    v_recorded := v_recorded + 1;
  end loop;

  return jsonb_build_object('recorded', v_recorded);
end;
$$;

revoke all on function public.record_ranked_hand_stats(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_ranked_hand_stats(uuid, jsonb) to service_role;

-- ----------------------------------------------------------------------------
-- 9. Match-End Atomic LP + 18-Badge Batch Flush + Daily Ticket:
--    public.settle_ranked_room_lp(p_room_id uuid)
--    - Runs ONLY once when status = 'finished' AND is_ranked = true AND lp_settled = false
--    - Keeps exact 6-player 2/2/2 LP settlement (+30/+15/+5/-5/-15/-30, 0 LP floor)
--    - Updates current_win_streak & best_win_streak
--    - Flushes ALL deferred room_match_stats counters + match-end evaluations into
--      user_badge_progress & user_badges (including metadata.count sync!)
--    - Awards Daily First 1st-Place AI God-Eye Ticket (KST date, max 10 cap)
--    - Deletes temporary room_match_stats & hand_action_events for this room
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
  v_missing record;
  v_fallback_nick text;
  v_player record;
  v_profile public.player_profiles%rowtype;
  v_stats jsonb;
  v_lp_before integer;
  v_base_delta integer;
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

  -- Ensure every human participant has a player_profiles row (collision-safe)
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

  -- Lock all human participant profiles in deterministic order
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

  for v_player in
    select
      p.id,
      p.user_id,
      p.is_bot,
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
    -- AI bots NEVER touch player_profiles, badges, or tickets
    if v_player.is_bot or v_player.user_id is null then
      update public.players
      set finish_rank = v_player.resolved_rank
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
      and rms.user_id = v_player.user_id;

    v_stats := coalesce(v_stats, '{}'::jsonb);

    v_lp_before := coalesce(v_profile.lp, 1000);
    v_base_delta := v_lp_table[least(greatest(v_player.resolved_rank, 1), array_length(v_lp_table, 1))];
    v_lp_after := greatest(0, v_lp_before + v_base_delta);
    v_lp_delta := v_lp_after - v_lp_before;

    v_next_games := coalesce(v_profile.games_played, 0) + 1;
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
    -- Match-End Batch Flush of ALL 17 Gameplay Badges (Zero mid-match leakage!)
    -- ========================================================================
    v_match_unlocked := '{}'::text[];
    v_hands_played := coalesce((v_stats->>'hands_played')::integer, 0);
    v_preflop_folds := coalesce((v_stats->>'preflop_folds')::integer, 0);
    v_dipped_5bb := coalesce((v_stats->>'dipped_below_5bb')::boolean, false);
    v_bust_kills := coalesce((v_stats->>'bust_kills')::integer, 0);

    -- [Common 1] first_ranked (milestone, no count)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', least(v_next_games, 1), 1, 1, false);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;

    -- [Common 2] first_win (milestone, no count)
    if v_next_wins >= 1 then
      v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_win', 1, 1, 1, false);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_win'); end if;
    end if;

    -- [Common 3] games_20 (cumulative N판, synced to games_played)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'games_20', v_next_games, v_next_games, 20, true);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'games_20'); end if;

    -- [Common 4] hand_full_house (cumulative, target 1)
    v_cnt := coalesce((v_stats->>'hand_full_house')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_full_house', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_full_house'); end if;
    end if;

    -- [Rare 5] bluff_master (cumulative, target 10)
    v_cnt := coalesce((v_stats->>'bluff_master')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'bluff_master', v_cnt, 10, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'bluff_master'); end if;
    end if;

    -- [Rare 6] official_badbeat (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'official_badbeat')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'official_badbeat', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'official_badbeat'); end if;
    end if;

    -- [Rare 7] ice_heart (cumulative, target 1: >= 15 hands, >= 70% preflop fold rate, rank <= 2)
    if v_player.resolved_rank <= 2
      and v_hands_played >= 15
      and (v_preflop_folds::numeric / greatest(1, v_hands_played)::numeric) >= 0.70 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'ice_heart', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'ice_heart'); end if;
    end if;

    -- [Rare 8] allin_winner_10 (cumulative, target 10)
    v_cnt := coalesce((v_stats->>'allin_winner_10')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'allin_winner_10', v_cnt, 10, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'allin_winner_10'); end if;
    end if;

    -- [Rare 9] table_reaper (cumulative, target 1: >= 3 direct bust kills in one match)
    if v_bust_kills >= 3 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'table_reaper', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'table_reaper'); end if;
    end if;

    -- [Epic 10] hero_call (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'hero_call')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_call', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_call'); end if;
    end if;

    -- [Epic 11] hero_fold (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'hero_fold')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hero_fold', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hero_fold'); end if;
    end if;

    -- [Epic 12] phoenix (cumulative, target 1: dipped <= 5 BB alive & won 1st place)
    if v_player.resolved_rank = 1 and v_dipped_5bb then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'phoenix', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'phoenix'); end if;
    end if;

    -- [Epic 13] win_streak_3 (best_record N연승: progress = current_win_streak, badge count = best_win_streak)
    v_did_unlock := private.sync_absolute_badge(
      v_player.user_id,
      'win_streak_3',
      v_next_streak,
      v_next_best_streak,
      3,
      true
    );
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'win_streak_3'); end if;

    -- [Epic 14] seven_two_curse (cumulative, target 1)
    v_cnt := coalesce((v_stats->>'seven_two_curse')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'seven_two_curse', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'seven_two_curse'); end if;
    end if;

    -- [Epic 15] river_miracle (cumulative, target 5)
    v_cnt := coalesce((v_stats->>'river_miracle')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'river_miracle', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'river_miracle'); end if;
    end if;

    -- [Epic 16] hand_quads (cumulative, target 3)
    v_cnt := coalesce((v_stats->>'hand_quads')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_quads', v_cnt, 3, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_quads'); end if;
    end if;

    -- [Legendary 18] royal_blood (cumulative, target 1)
    v_cnt := coalesce((v_stats->>'royal_blood')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'royal_blood', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'royal_blood'); end if;
    end if;

    update public.players
    set
      finish_rank = v_player.resolved_rank,
      lp_before = v_lp_before,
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

  -- Clean up sealed temporary tables & matched queue rows once match is settled
  delete from public.room_match_stats where room_id = p_room_id;
  delete from public.hand_action_events where room_id = p_room_id;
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

-- ----------------------------------------------------------------------------
-- 10. Upgrade settle_online_hand, reveal_showdown_cards, Server Action Trigger
--     & commit_game_state
--     - Keeps EXACT existing RPC signatures (zero breaking changes!)
--     - Accumulates hands_played, dipped_below_5bb, and _handBadgeEvents ONLY
--       in sealed public.room_match_stats (never in Realtime tables!)
--     - Strips _handBadgeEvents before persisting hand_settlements.result_json
-- ----------------------------------------------------------------------------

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
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_bb integer;
  v_p record;
  v_cur_stats jsonb;
  v_next_stats jsonb;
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

  -- Official Ranked ONLY: record hands_played & dipped_below_5bb into SEALED room_match_stats
  if v_room.is_ranked then
    v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

    for v_p in
      select p.user_id, p.chips, p.hand_start_chips
      from public.players p
      where p.room_id = p_room_id
        and p.is_bot = false
        and p.user_id is not null
        and p.is_eliminated = false
        and p.hand_start_chips > 0
    loop
      if not exists (select 1 from public.player_profiles where user_id = v_p.user_id) then
        continue;
      end if;

      insert into public.room_match_stats (room_id, user_id, stats, updated_at)
      values (p_room_id, v_p.user_id, '{}'::jsonb, now())
      on conflict (room_id, user_id) do nothing;

      select stats into v_cur_stats
      from public.room_match_stats
      where room_id = p_room_id
        and user_id = v_p.user_id
      for update;

      v_next_stats := coalesce(v_cur_stats, '{}'::jsonb)
        || jsonb_build_object(
          'hands_played',
          coalesce((v_cur_stats->>'hands_played')::integer, 0) + 1
        )
        || case
          when (v_p.chips > 0 and v_p.chips <= v_bb * 5)
            or (v_p.hand_start_chips > 0 and v_p.hand_start_chips <= v_bb * 5)
            then jsonb_build_object('dipped_below_5bb', true)
          else '{}'::jsonb
        end;

      update public.room_match_stats
      set
        stats = v_next_stats,
        updated_at = now()
      where room_id = p_room_id
        and user_id = v_p.user_id;
    end loop;

    if p_result_json ? '_handBadgeEvents' then
      perform public.record_ranked_hand_stats(p_room_id, p_result_json->'_handBadgeEvents');
    end if;
  end if;

  -- Clean up temporary Turn/River action log for this settled hand
  delete from public.hand_action_events
  where room_id = p_room_id
    and hand_number = p_hand_number;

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
    p_result_json - '_handBadgeEvents'
  );

  update public.rooms
  set
    status = v_next_status,
    street = 'showdown',
    pot = 0,
    current_bet = 0,
    street_raise_count = 0,
    all_in_before_river = false,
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
    v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
    if not coalesce((v_bot_end->>'finished')::boolean, false) then
      perform public.check_and_finalize_forfeit_victory(p_room_id);
    end if;
  end if;

  return p_result_json - '_handBadgeEvents';
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- Update reveal_showdown_cards: mark all_in_before_river = true when revealing before River (< 5 board cards)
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

  if v_updated_count > 0 or coalesce(cardinality(v_room.community_cards), 0) < 5 then
    update public.rooms
    set
      all_in_before_river = case
        when coalesce(cardinality(community_cards), 0) < 5 then true
        else all_in_before_river
      end,
      updated_at = now()
    where id = p_room_id;
  end if;

  return v_updated_count > 0;
end;
$$;

revoke all on function public.reveal_showdown_cards(uuid) from public, anon;
grant execute on function public.reveal_showdown_cards(uuid) to authenticated;

-- Sealed Server-Side Trigger on public.players (AFTER UPDATE):
-- Fires BEFORE commit_game_state updates public.rooms, so rooms still holds exact pre-action
-- street, pot, current_bet, current_turn_seat, and last_aggressor_seat!
-- 1. Preflop folds -> increments sealed public.room_match_stats.preflop_folds
-- 2. Turn/River bet/raise/call/fold -> records sealed public.hand_action_events
drop trigger if exists trg_track_ranked_preflop_fold on public.players;
drop function if exists private.track_ranked_preflop_fold();

create or replace function private.track_ranked_player_action()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms%rowtype;
  v_added integer;
  v_aggressor_id uuid := null;
  v_is_forced boolean;
begin
  select * into v_room
  from public.rooms
  where id = new.room_id;

  -- Strictly official ranked playing rooms ONLY
  if not found
    or v_room.is_ranked <> true
    or v_room.game_mode <> 'online'
    or v_room.status <> 'playing'
    or v_room.hand_number < 1 then
    return null;
  end if;

  -- 1. Preflop fold -> sealed room_match_stats.preflop_folds (for ice_heart)
  if v_room.street = 'preflop'
    and old.is_folded = false
    and new.is_folded = true
    and new.is_bot = false
    and new.user_id is not null
    and old.is_eliminated = false then
    if exists (select 1 from public.player_profiles where user_id = new.user_id) then
      insert into public.room_match_stats (room_id, user_id, stats, updated_at)
      values (new.room_id, new.user_id, jsonb_build_object('preflop_folds', 1), pg_catalog.now())
      on conflict (room_id, user_id) do update
        set
          stats = jsonb_set(
            coalesce(public.room_match_stats.stats, '{}'::jsonb),
            '{preflop_folds}',
            to_jsonb(coalesce((public.room_match_stats.stats->>'preflop_folds')::integer, 0) + 1),
            true
          ),
          updated_at = pg_catalog.now();
    end if;
    return null;
  end if;

  -- 2. Turn/River active turn actions -> sealed hand_action_events (bluff_master, hero_call, hero_fold)
  if v_room.street in ('turn', 'river')
    and v_room.current_turn_seat is not null
    and new.seat_index = v_room.current_turn_seat
    and old.is_eliminated = false
    and old.is_folded = false then

    if v_room.last_aggressor_seat is not null and v_room.last_aggressor_seat <> new.seat_index then
      select p.id into v_aggressor_id
      from public.players p
      where p.room_id = new.room_id
        and p.seat_index = v_room.last_aggressor_seat
      limit 1;
    end if;

    v_added := greatest(0, coalesce(new.total_hand_bet, 0) - coalesce(old.total_hand_bet, 0));
    v_is_forced := (
      coalesce(new.consecutive_timeouts, 0) > coalesce(old.consecutive_timeouts, 0)
      or coalesce(new.has_left, false) = true
      or coalesce(new.is_sitting_out, false) = true
    );

    if old.is_folded = false and new.is_folded = true then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'fold',
        greatest(0, coalesce(v_room.current_bet, 0) - coalesce(old.current_bet, 0)),
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        v_is_forced
      );
    elsif v_added > 0 and (coalesce(old.current_bet, 0) + v_added) > coalesce(v_room.current_bet, 0) then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'bet_or_raise',
        v_added,
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        false
      );
    elsif v_added > 0 and (coalesce(old.current_bet, 0) + v_added) <= coalesce(v_room.current_bet, 0) then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'call',
        v_added,
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        false
      );
    end if;
  end if;

  return null;
end;
$$;

drop trigger if exists trg_track_ranked_player_action on public.players;
create trigger trg_track_ranked_player_action
  after update of is_folded, total_hand_bet on public.players
  for each row
  when (
    (old.is_folded = false and new.is_folded = true)
    or (new.total_hand_bet > old.total_hand_bet)
  )
  execute function private.track_ranked_player_action();

revoke all on function private.track_ranked_player_action() from public, anon, authenticated;

-- Update commit_game_state: preserve SECURITY INVOKER, remove match_stats ref, track all_in_before_river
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
  v_contender_count integer := 0;
  v_next_solo_hands integer;
  v_next_finish_reason text;
  v_next_raise_count integer;
  v_next_all_in_before_river boolean;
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

  select count(*)
  into v_contender_count
  from public.players p
  where p.room_id = p_room_id
    and p.is_eliminated = false
    and p.is_folded = false;

  if v_next_hand_number <> v_room.hand_number or v_next_status <> 'playing' then
    v_next_all_in_before_river := false;
  elsif v_room.street in ('preflop', 'flop', 'turn')
    and v_next_street = 'showdown'
    and v_contender_count >= 2
    and coalesce(cardinality(v_room.community_cards), 0) < 5 then
    v_next_all_in_before_river := true;
  else
    v_next_all_in_before_river := coalesce(v_room.all_in_before_river, false);
  end if;

  if v_room.status <> 'playing' and v_next_status = 'playing' then
    update public.players
    set
      consecutive_timeouts = 0,
      is_sitting_out = false,
      has_left = false,
      newly_unlocked_badges = '{}'::text[],
      earned_god_eye_ticket = false,
      god_eye_ticket_capped = false
    where room_id = p_room_id;
    v_next_solo_hands := 0;
    v_next_finish_reason := null;
    v_next_raise_count := 0;
    v_next_all_in_before_river := false;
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
    all_in_before_river = v_next_all_in_before_river,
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


-- ============================================================================
-- Step 3-5.5: Official Ranked Top-Half Cut (7 Skill Badges) +
--             Friendly Room Exclusive Session Awards (Realtime Synced)
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 핵심 원칙:
--   1. 공식 랭크전(is_ranked = true): 실력 훈장 7종은 순방(finish_rank <= ceil(total/2)) 시에만 반영.
--   2. 친선전(is_ranked = false AND game_mode = 'online'): AI 봇·게스트 포함 전원 room_match_stats로
--      임시 집계 후 매치 종료 시 rooms.session_awards(일회성)에만 저장.
--      user_badges / user_badge_progress / player_profiles에는 절대 쓰지 않음!
--   3. 오프라인 칩 보드(game_mode = 'offline') 완전 격리.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extensions: rooms.session_awards & player_id-keyed room_match_stats
-- ----------------------------------------------------------------------------

alter table public.rooms
  add column if not exists session_awards jsonb null;

-- Rebuild sealed temporary table `public.room_match_stats` keyed by (room_id, player_id)
-- so friendly room AI bots (user_id IS NULL) & guests without player_profiles never hit FK errors.
drop table if exists public.room_match_stats cascade;

create table public.room_match_stats (
  room_id uuid not null references public.rooms(id) on delete cascade,
  player_id uuid not null references public.players(id) on delete cascade,
  user_id uuid null,
  stats jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (room_id, player_id)
);

create index if not exists idx_room_match_stats_room_user
  on public.room_match_stats (room_id, user_id)
  where user_id is not null;

alter table public.room_match_stats enable row level security;

revoke all on table public.room_match_stats from public, anon, authenticated;
grant select, insert, update, delete on table public.room_match_stats to service_role;

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'room_match_stats'
  loop
    execute format('drop policy if exists %I on public.room_match_stats;', v_pol.policyname);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 2. Sealed Per-Hand Stat Accumulator (Ranked Humans + Friendly All Players)
--    Replaces record_ranked_hand_stats with player_id keying & pots_won counter
-- ----------------------------------------------------------------------------

create or replace function public.record_ranked_hand_stats(
  p_room_id uuid,
  p_hand_events jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.jwt() ->> 'role', current_setting('request.jwt.claim.role', true), '');
  v_room public.rooms%rowtype;
  v_evt record;
  v_player public.players%rowtype;
  v_cur jsonb;
  v_next jsonb;
  v_key text;
  v_delta integer;
  v_recorded integer := 0;
  v_counter_keys text[] := array[
    'hand_full_house',
    'bluff_master',
    'official_badbeat',
    'allin_winner_10',
    'hero_call',
    'hero_fold',
    'seven_two_curse',
    'river_miracle',
    'hand_quads',
    'royal_blood',
    'bust_kills',
    'pots_won'
  ];
begin
  if v_jwt_role <> 'service_role' then
    raise exception 'SERVICE_ROLE_ONLY';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id;

  -- Strictly online rooms ONLY (offline board completely isolated)
  if not found or v_room.game_mode <> 'online' then
    return jsonb_build_object('recorded', 0, 'reason', 'NOT_ONLINE_ROOM');
  end if;

  if p_hand_events is null or jsonb_typeof(p_hand_events) <> 'array' then
    return jsonb_build_object('recorded', 0);
  end if;

  for v_evt in select value from jsonb_array_elements(p_hand_events)
  loop
    select * into v_player
    from public.players
    where id = (v_evt.value->>'playerId')::uuid
      and room_id = p_room_id;

    if not found then
      continue;
    end if;

    -- Official Ranked: strictly human players with user_id ONLY (bots never tracked)
    if v_room.is_ranked = true and (v_player.is_bot = true or v_player.user_id is null) then
      continue;
    end if;

    insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
    values (p_room_id, v_player.id, v_player.user_id, '{}'::jsonb, now())
    on conflict (room_id, player_id) do nothing;

    select stats into v_cur
    from public.room_match_stats
    where room_id = p_room_id
      and player_id = v_player.id
    for update;

    v_next := coalesce(v_cur, '{}'::jsonb);

    foreach v_key in array v_counter_keys
    loop
      v_delta := coalesce((v_evt.value->>v_key)::integer, 0);
      if v_delta > 0 then
        v_next := jsonb_set(
          v_next,
          array[v_key],
          to_jsonb(coalesce((v_next->>v_key)::integer, 0) + v_delta),
          true
        );
      end if;
    end loop;

    update public.room_match_stats
    set
      stats = v_next,
      updated_at = now()
    where room_id = p_room_id
      and player_id = v_player.id;

    v_recorded := v_recorded + 1;
  end loop;

  return jsonb_build_object('recorded', v_recorded);
end;
$$;

revoke all on function public.record_ranked_hand_stats(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_ranked_hand_stats(uuid, jsonb) to service_role;

-- ----------------------------------------------------------------------------
-- 3. Friendly-Only Ephemeral Session Awards Calculator (Zero Permanent Writes!)
--    - Computes up to 4 session highlights (max 2 per player -> anti-monopoly)
--    - Fallback: 1 award ('오늘의 칩 포식자') if no highlight events occurred
--    - NEVER touches user_badges, user_badge_progress, or player_profiles!
--    - Cleans up room_match_stats & hand_action_events for this room
-- ----------------------------------------------------------------------------

create or replace function public.finalize_friendly_session_awards(
  p_room_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.rooms%rowtype;
  v_awards jsonb := '[]'::jsonb;
  v_player_counts jsonb := '{}'::jsonb;
  v_award_total integer := 0;
  v_cand record;
  v_detail text;
begin
  select * into v_room
  from public.rooms
  where id = p_room_id;

  if not found or v_room.game_mode <> 'online' or v_room.is_ranked = true then
    return null;
  end if;

  if v_room.session_awards is not null then
    return v_room.session_awards;
  end if;

  -- Helper pattern: for each of 8 candidates in priority order, select top qualifier
  -- with fewer than 2 awards already (tie-break: fewer awards -> higher finish_rank -> chips -> seat)

  -- 1. 오늘의 블러프 왕 (bluff_master >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'bluff_master')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'bluff_master')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'bluff_king',
        'title', '오늘의 블러프 왕',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '블러핑 ' || v_cand.metric::text || '회 성공'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 2. 오늘의 억까왕 (official_badbeat >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'official_badbeat')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'official_badbeat')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'badbeat_king',
        'title', '오늘의 억까왕',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '리버 역전패 ' || v_cand.metric::text || '회'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 3. 최고의 히어로 콜 (hero_call >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'hero_call')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'hero_call')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'hero_call_king',
        'title', '최고의 히어로 콜',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '블러프 적발 ' || v_cand.metric::text || '회'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 4. 신의 직관 (hero_fold >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'hero_fold')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'hero_fold')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'god_intuition',
        'title', '신의 직관',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '투페어 이상 칼폴드 ' || v_cand.metric::text || '회'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 5. 인간 불사조 (dipped_below_5bb = true AND 1st place)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      1 as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and p.finish_rank = 1
      and coalesce((rms.stats->>'dipped_below_5bb')::boolean, false) = true
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'human_phoenix',
        'title', '인간 불사조',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', 1,
        'detail', '5 BB 이하 위기에서 대역전 우승'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 6. 7-2의 광인 (seven_two_curse >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'seven_two_curse')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'seven_two_curse')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'seven_two_maniac',
        'title', '7-2의 광인',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '7-2o로 10 BB+ 팟 ' || v_cand.metric::text || '회 획득'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 7. 테이블 학살자 (bust_kills >= 2)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'bust_kills')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'bust_kills')::integer, 0) >= 2
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'table_reaper',
        'title', '테이블 학살자',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '상대 ' || v_cand.metric::text || '명 직접 탈락'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- 8. 올인 야수 (allin_winner_10 >= 1)
  if v_award_total < 4 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'allin_winner_10')::integer, 0) as metric
    into v_cand
    from public.players p
    join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
      and coalesce((rms.stats->>'allin_winner_10')::integer, 0) >= 1
      and coalesce((v_player_counts->>(p.id::text))::integer, 0) < 2
    order by
      metric desc,
      coalesce((v_player_counts->>(p.id::text))::integer, 0) asc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_awards := v_awards || jsonb_build_array(jsonb_build_object(
        'awardId', 'allin_beast',
        'title', '올인 야수',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', v_cand.metric,
        'detail', '올인 쇼다운 ' || v_cand.metric::text || '회 승리'
      ));
      v_player_counts := jsonb_set(v_player_counts, array[v_cand.player_id::text], to_jsonb(coalesce((v_player_counts->>(v_cand.player_id::text))::integer, 0) + 1), true);
      v_award_total := v_award_total + 1;
    end if;
  end if;

  -- Minimal fallback (only if 0 special awards occurred): '오늘의 칩 포식자' (top pots_won)
  if v_award_total = 0 then
    select
      p.id as player_id,
      p.nickname,
      p.is_bot,
      coalesce((rms.stats->>'pots_won')::integer, 0) as metric
    into v_cand
    from public.players p
    left join public.room_match_stats rms
      on rms.room_id = p.room_id and rms.player_id = p.id
    where p.room_id = p_room_id
    order by
      metric desc,
      coalesce(p.finish_rank, 999) asc,
      p.chips desc,
      p.seat_index asc
    limit 1;

    if found then
      v_detail := case
        when v_cand.metric > 0 then '총 ' || v_cand.metric::text || '개 팟 획득'
        else '최종 테이블 칩 선두'
      end;

      v_awards := jsonb_build_array(jsonb_build_object(
        'awardId', 'chip_predator',
        'title', '오늘의 칩 포식자',
        'playerId', v_cand.player_id,
        'nickname', v_cand.nickname,
        'isBot', v_cand.is_bot,
        'count', greatest(v_cand.metric, 1),
        'detail', v_detail
      ));
    end if;
  end if;

  -- Clean up temporary sealed tables after computing friendly session awards
  delete from public.room_match_stats where room_id = p_room_id;
  delete from public.hand_action_events where room_id = p_room_id;

  return v_awards;
end;
$$;

revoke all on function public.finalize_friendly_session_awards(uuid) from public, anon, authenticated;
grant execute on function public.finalize_friendly_session_awards(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 4. Room Status Transition Trigger:
--    - On Friendly Online finish (normal, forfeit, or bot-practice end):
--      automatically computes & embeds NEW.session_awards in the SAME atomic UPDATE!
--    - On Fresh Start / Restart (waiting|finished -> playing):
--      resets NEW.session_awards = NULL and purges stale room_match_stats/hand_action_events.
-- ----------------------------------------------------------------------------

create or replace function private.handle_room_session_lifecycle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.game_mode <> 'online' then
    return new;
  end if;

  -- Starting or restarting a game: clear previous ephemeral stats & session awards
  if old.status <> 'playing' and new.status = 'playing' then
    new.session_awards := null;
    delete from public.room_match_stats where room_id = new.id;
    delete from public.hand_action_events where room_id = new.id;
    return new;
  end if;

  -- Friendly online room finishing (any finish path): compute ephemeral session_awards once
  if old.status = 'playing'
    and new.status = 'finished'
    and new.is_ranked = false
    and new.session_awards is null then
    new.session_awards := public.finalize_friendly_session_awards(new.id);
  end if;

  return new;
end;
$$;

drop trigger if exists trg_handle_room_session_lifecycle on public.rooms;
create trigger trg_handle_room_session_lifecycle
  before update of status on public.rooms
  for each row
  when (old.status is distinct from new.status)
  execute function private.handle_room_session_lifecycle();

revoke all on function private.handle_room_session_lifecycle() from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 5. Update Official Ranked Settlement (`settle_ranked_room_lp`) with Top-Half Cut:
--    - Top-Half Cutoff: resolved_rank <= ceil(total_players / 2.0)
--    - 7 Skill Badges gated strictly by Top-Half:
--      bluff_master, allin_winner_10, table_reaper, hero_call, hero_fold,
--      seven_two_curse, river_miracle
--    - 6 Unconditional Badges unchanged:
--      official_badbeat, first_ranked, games_20, hand_full_house, hand_quads, royal_blood
--    - 5 Existing Top-Rank / Weekly Badges unchanged:
--      first_win, phoenix, win_streak_3, ice_heart, weekly_top_100
--    - Joins room_match_stats via player_id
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
  v_lp_before integer;
  v_base_delta integer;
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

  -- Top-Half Cut: ceil(totalPlayers / 2) -> 6p: <=3, 4p: <=2, 2p: <=1
  v_top_half_cutoff := ceil(greatest(v_total_players, 1)::numeric / 2.0)::integer;

  -- Ensure every human participant has a player_profiles row (collision-safe)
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

  -- Lock all human participant profiles in deterministic order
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

  for v_player in
    select
      p.id,
      p.user_id,
      p.is_bot,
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
    -- AI bots NEVER touch player_profiles, badges, or tickets
    if v_player.is_bot or v_player.user_id is null then
      update public.players
      set finish_rank = v_player.resolved_rank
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

    v_lp_before := coalesce(v_profile.lp, 1000);
    v_base_delta := v_lp_table[least(greatest(v_player.resolved_rank, 1), array_length(v_lp_table, 1))];
    v_lp_after := greatest(0, v_lp_before + v_base_delta);
    v_lp_delta := v_lp_after - v_lp_before;

    v_next_games := coalesce(v_profile.games_played, 0) + 1;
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
    -- ========================================================================
    v_match_unlocked := '{}'::text[];
    v_hands_played := coalesce((v_stats->>'hands_played')::integer, 0);
    v_preflop_folds := coalesce((v_stats->>'preflop_folds')::integer, 0);
    v_dipped_5bb := coalesce((v_stats->>'dipped_below_5bb')::boolean, false);
    v_bust_kills := coalesce((v_stats->>'bust_kills')::integer, 0);

    -- [Unconditional 1/6] first_ranked (milestone, no count)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_ranked', least(v_next_games, 1), 1, 1, false);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_ranked'); end if;

    -- [Top-Rank 1/5] first_win (rank 1 milestone, no count)
    if v_next_wins >= 1 then
      v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'first_win', 1, 1, 1, false);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'first_win'); end if;
    end if;

    -- [Unconditional 2/6] games_20 (cumulative N판)
    v_did_unlock := private.sync_absolute_badge(v_player.user_id, 'games_20', v_next_games, v_next_games, 20, true);
    if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'games_20'); end if;

    -- [Unconditional 3/6] hand_full_house (probability hand, no Top-Half gate)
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

    -- [Unconditional 4/6] official_badbeat (no Top-Half gate!)
    v_cnt := coalesce((v_stats->>'official_badbeat')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'official_badbeat', v_cnt, 5, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'official_badbeat'); end if;
    end if;

    -- [Top-Rank 2/5] ice_heart (rank <= 2, >= 15 hands, >= 70% preflop fold rate)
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

    -- [Top-Half Skill 3/7] table_reaper (>= 3 direct bust kills in one match + Top-Half)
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

    -- [Top-Rank 3/5] phoenix (rank 1 + dipped <= 5 BB alive)
    if v_player.resolved_rank = 1 and v_dipped_5bb then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'phoenix', 1, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'phoenix'); end if;
    end if;

    -- [Top-Rank 4/5] win_streak_3 (rank 1 streak)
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

    -- [Unconditional 5/6] hand_quads (probability hand, no Top-Half gate)
    v_cnt := coalesce((v_stats->>'hand_quads')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'hand_quads', v_cnt, 3, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'hand_quads'); end if;
    end if;

    -- [Unconditional 6/6] royal_blood (probability hand, no Top-Half gate)
    v_cnt := coalesce((v_stats->>'royal_blood')::integer, 0);
    if v_cnt > 0 then
      v_did_unlock := private.apply_cumulative_badge(v_player.user_id, 'royal_blood', v_cnt, 1, true);
      if v_did_unlock then v_match_unlocked := array_append(v_match_unlocked, 'royal_blood'); end if;
    end if;

    update public.players
    set
      finish_rank = v_player.resolved_rank,
      lp_before = v_lp_before,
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
-- 6. Update settle_online_hand & Player Action Trigger for Friendly + Ranked Online
--    - Accumulates room_match_stats (by player_id) for ALL online rooms (ranked + friendly)
--    - Official Ranked ONLY calls settle_ranked_room_lp (permanent LP/badges/tickets)
--    - Friendly Online ONLY computes ephemeral rooms.session_awards via lifecycle trigger
--      (NEVER writes to user_badges / user_badge_progress / player_profiles!)
-- ----------------------------------------------------------------------------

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
  v_blind_bbs integer[] := array[10, 20, 40, 80, 100, 200];
  v_bb integer;
  v_p record;
  v_cur_stats jsonb;
  v_next_stats jsonb;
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

  -- Record hands_played, dipped_below_5bb, and _handBadgeEvents into SEALED room_match_stats
  -- (Ranked: humans only; Friendly: all seated players incl. bots & guests for ephemeral session awards)
  v_bb := v_blind_bbs[least(((greatest(v_room.hand_number, 1) - 1) / 8) + 1, array_length(v_blind_bbs, 1))];

  for v_p in
    select p.id as player_id, p.user_id, p.is_bot, p.chips, p.hand_start_chips
    from public.players p
    where p.room_id = p_room_id
      and p.is_eliminated = false
      and p.hand_start_chips > 0
  loop
    if v_room.is_ranked = true and (v_p.is_bot = true or v_p.user_id is null) then
      continue;
    end if;

    insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
    values (p_room_id, v_p.player_id, v_p.user_id, '{}'::jsonb, now())
    on conflict (room_id, player_id) do nothing;

    select stats into v_cur_stats
    from public.room_match_stats
    where room_id = p_room_id
      and player_id = v_p.player_id
    for update;

    v_next_stats := coalesce(v_cur_stats, '{}'::jsonb)
      || jsonb_build_object(
        'hands_played',
        coalesce((v_cur_stats->>'hands_played')::integer, 0) + 1
      )
      || case
        when (v_p.chips > 0 and v_p.chips <= v_bb * 5)
          or (v_p.hand_start_chips > 0 and v_p.hand_start_chips <= v_bb * 5)
          then jsonb_build_object('dipped_below_5bb', true)
        else '{}'::jsonb
      end;

    update public.room_match_stats
    set
      stats = v_next_stats,
      updated_at = now()
    where room_id = p_room_id
      and player_id = v_p.player_id;
  end loop;

  if p_result_json ? '_handBadgeEvents' then
    perform public.record_ranked_hand_stats(p_room_id, p_result_json->'_handBadgeEvents');
  end if;

  -- Clean up temporary Turn/River action log for this settled hand
  delete from public.hand_action_events
  where room_id = p_room_id
    and hand_number = p_hand_number;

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
    p_result_json - '_handBadgeEvents'
  );

  -- Note: when v_next_status = 'finished' and is_ranked = false,
  -- trg_handle_room_session_lifecycle computes NEW.session_awards atomically here!
  update public.rooms
  set
    status = v_next_status,
    street = 'showdown',
    pot = 0,
    current_bet = 0,
    street_raise_count = 0,
    all_in_before_river = false,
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
    v_bot_end := public.check_and_finalize_bot_practice_end(p_room_id);
    if not coalesce((v_bot_end->>'finished')::boolean, false) then
      perform public.check_and_finalize_forfeit_victory(p_room_id);
    end if;
  end if;

  return p_result_json - '_handBadgeEvents';
end;
$$;

revoke execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb)
  to service_role;

-- Update player action trigger to cover BOTH official ranked & friendly online rooms
-- (keyed by player_id in room_match_stats; offline chip board remains 100% isolated)
create or replace function private.track_ranked_player_action()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms%rowtype;
  v_added integer;
  v_aggressor_id uuid := null;
  v_is_forced boolean;
begin
  select * into v_room
  from public.rooms
  where id = new.room_id;

  -- Strictly online playing rooms ONLY (offline chip board 100% excluded)
  if not found
    or v_room.game_mode <> 'online'
    or v_room.status <> 'playing'
    or v_room.hand_number < 1 then
    return null;
  end if;

  -- 1. Preflop fold -> sealed room_match_stats.preflop_folds (keyed by player_id)
  if v_room.street = 'preflop'
    and old.is_folded = false
    and new.is_folded = true
    and old.is_eliminated = false then
    if v_room.is_ranked = false or (new.is_bot = false and new.user_id is not null) then
      insert into public.room_match_stats (room_id, player_id, user_id, stats, updated_at)
      values (new.room_id, new.id, new.user_id, jsonb_build_object('preflop_folds', 1), pg_catalog.now())
      on conflict (room_id, player_id) do update
        set
          stats = jsonb_set(
            coalesce(public.room_match_stats.stats, '{}'::jsonb),
            '{preflop_folds}',
            to_jsonb(coalesce((public.room_match_stats.stats->>'preflop_folds')::integer, 0) + 1),
            true
          ),
          updated_at = pg_catalog.now();
    end if;
    return null;
  end if;

  -- 2. Turn/River active turn actions -> sealed hand_action_events (bluff_master, hero_call, hero_fold)
  if v_room.street in ('turn', 'river')
    and v_room.current_turn_seat is not null
    and new.seat_index = v_room.current_turn_seat
    and old.is_eliminated = false
    and old.is_folded = false then

    if v_room.last_aggressor_seat is not null and v_room.last_aggressor_seat <> new.seat_index then
      select p.id into v_aggressor_id
      from public.players p
      where p.room_id = new.room_id
        and p.seat_index = v_room.last_aggressor_seat
      limit 1;
    end if;

    v_added := greatest(0, coalesce(new.total_hand_bet, 0) - coalesce(old.total_hand_bet, 0));
    v_is_forced := (
      coalesce(new.consecutive_timeouts, 0) > coalesce(old.consecutive_timeouts, 0)
      or coalesce(new.has_left, false) = true
      or coalesce(new.is_sitting_out, false) = true
    );

    if old.is_folded = false and new.is_folded = true then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'fold',
        greatest(0, coalesce(v_room.current_bet, 0) - coalesce(old.current_bet, 0)),
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        v_is_forced
      );
    elsif v_added > 0 and (coalesce(old.current_bet, 0) + v_added) > coalesce(v_room.current_bet, 0) then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'bet_or_raise',
        v_added,
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        false
      );
    elsif v_added > 0 and (coalesce(old.current_bet, 0) + v_added) <= coalesce(v_room.current_bet, 0) then
      insert into public.hand_action_events (
        room_id,
        hand_number,
        street,
        actor_player_id,
        action_type,
        amount,
        pot_before,
        facing_aggressor_player_id,
        is_forced
      )
      values (
        new.room_id,
        v_room.hand_number,
        v_room.street,
        new.id,
        'call',
        v_added,
        greatest(0, coalesce(v_room.pot, 0)),
        v_aggressor_id,
        false
      );
    end if;
  end if;

  return null;
end;
$$;

revoke all on function private.track_ranked_player_action() from public, anon, authenticated;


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


-- ============================================================================
-- Step 3-5.7: Room Access Security Hardening
--             1) Mode-verified `join_room_by_code(p_code, p_nickname, p_expected_mode)`
--             2) Hard block on joining ranked rooms by code (even for existing members)
--             3) Zero-Trust RLS on `public.rooms` & `public.players` blocking
--                non-members from reading or inserting into ranked rooms via API/Realtime
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Recursion-Safe Private RLS Helpers
-- ----------------------------------------------------------------------------

create or replace function private.is_ranked_room(target_room_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select coalesce((
    select r.is_ranked
    from public.rooms r
    where r.id = target_room_id
  ), false);
$$;

create or replace function private.is_waiting_private_room(target_room_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.rooms r
    where r.id = target_room_id
      and r.status = 'waiting'
      and r.is_ranked = false
  );
$$;

revoke all on function private.is_ranked_room(uuid) from public;
grant execute on function private.is_ranked_room(uuid) to authenticated;

revoke all on function private.is_waiting_private_room(uuid) from public;
grant execute on function private.is_waiting_private_room(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Harden RLS Policies on `public.rooms` & `public.players`
--    - Ranked rooms (`is_ranked = true`): ONLY matched seated members can SELECT
--      rooms/players or receive Realtime updates; direct client INSERT into
--      ranked rooms or ranked players is 100% blocked.
--    - Private friendly & offline rooms (`is_ranked = false`): remain accessible
--      for code lookup, waiting room join, and 1-second reconnect.
-- ----------------------------------------------------------------------------

-- public.rooms SELECT: hide ranked rooms from non-members
drop policy if exists "Authenticated users can view rooms" on public.rooms;
create policy "Authenticated users can view rooms"
  on public.rooms
  for select
  to authenticated
  using (
    is_ranked = false
    or private.is_room_member(id)
    or (select auth.uid()) = host_user_id
  );

-- public.rooms INSERT: prevent clients from forging `is_ranked = true` rooms directly
drop policy if exists "Authenticated users can create rooms as host" on public.rooms;
create policy "Authenticated users can create rooms as host"
  on public.rooms
  for insert
  to authenticated
  with check (
    (select auth.uid()) = host_user_id
    and is_ranked = false
  );

-- public.players SELECT: hide ranked room player rosters from non-members
drop policy if exists "Authenticated users can view players" on public.players;
create policy "Authenticated users can view players"
  on public.players
  for select
  to authenticated
  using (
    not private.is_ranked_room(room_id)
    or private.is_room_member(room_id)
  );

-- public.players INSERT: block direct client seating into ranked or already-started rooms
drop policy if exists "Users can insert themselves as player" on public.players;
create policy "Users can insert themselves as player"
  on public.players
  for insert
  to authenticated
  with check (
    (select auth.uid()) = user_id
    and coalesce(is_bot, false) = false
    and private.is_waiting_private_room(room_id)
  );

-- ----------------------------------------------------------------------------
-- 3. Mode-Validated & Ranked-Blocked `public.join_room_by_code` RPC
--    - Rejects ALL `is_ranked = true` rooms with `INVALID_ROOM_MODE`
--      (ranked rooms are entered strictly via matchmaking or `rejoin_ranked_room`)
--    - Validates `p_expected_mode` ('friendly' | 'offline') against the room's actual mode:
--      * 'friendly' requires `game_mode = 'online' AND is_ranked = false`
--      * 'offline'  requires `game_mode = 'offline' AND is_ranked = false`
--    - Mismatch raises `INVALID_ROOM_MODE` -> UI displays "입장할 수 없는 방 코드입니다."
-- ----------------------------------------------------------------------------

drop function if exists public.join_room_by_code(text, text);
drop function if exists public.join_room_by_code(text, text, text);

create or replace function public.join_room_by_code(
  p_code text,
  p_nickname text,
  p_expected_mode text default null
)
returns public.players
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room public.rooms%rowtype;
  v_existing public.players%rowtype;
  v_max_seat integer;
  v_seat integer;
  v_player public.players%rowtype;
  v_clean_code text := upper(trim(coalesce(p_code, '')));
  v_clean_nick text := trim(coalesce(p_nickname, ''));
  v_expected text := nullif(lower(trim(coalesce(p_expected_mode, ''))), '');
  v_actual_mode text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if char_length(v_clean_nick) < 1 or char_length(v_clean_nick) > 20 then
    raise exception 'INVALID_NICKNAME';
  end if;

  if v_expected is not null and v_expected not in ('friendly', 'offline') then
    raise exception 'INVALID_ROOM_MODE';
  end if;

  select * into v_room
  from public.rooms
  where upper(trim(code)) = v_clean_code;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  -- Hard block: Ranked rooms can NEVER be entered via room code join
  if v_room.is_ranked = true then
    raise exception 'INVALID_ROOM_MODE';
  end if;

  -- Strict mode verification (prevents cross-mode entry between friendly & offline)
  v_actual_mode := case
    when v_room.game_mode = 'online' then 'friendly'
    else 'offline'
  end;

  if v_expected is not null and v_actual_mode <> v_expected then
    raise exception 'INVALID_ROOM_MODE';
  end if;

  -- Serialize simultaneous joins to the same room
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_room.id::text));

  -- If already seated in this matching non-ranked room, return existing record (1-sec reconnect)
  select * into v_existing
  from public.players
  where room_id = v_room.id
    and user_id = v_uid
    and is_bot = false;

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

  -- Friendly online rooms: 6-Max (seats 0..5); Offline chip board: 8-player (seats 0..7)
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

revoke all on function public.join_room_by_code(text, text, text) from public, anon;
grant execute on function public.join_room_by_code(text, text, text) to authenticated;


-- ============================================================================
-- Step 3-5.8: Friendly Room Return-to-Waiting-Lobby Flow & Clean Game Reset
--             1) `public.return_friendly_room_to_waiting(p_room_id)`
--             2) `public.leave_finished_friendly_room(p_room_id)`
--             3) Broaden `trg_cleanup_finished_room_cards` to clean any stale
--                decks/cards/settlements on ALL `<> 'playing' -> 'playing'` starts
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Safety-Net Trigger: Purge Stale Hand Data on Every Fresh Game Start
--    (Covers both `waiting -> playing` after lobby return AND `finished -> playing`)
-- ----------------------------------------------------------------------------

create or replace function private.cleanup_finished_room_cards()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status <> 'playing' and new.status = 'playing' and new.game_mode = 'online' then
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
  when (old.status <> 'playing' and new.status = 'playing')
  execute function private.cleanup_finished_room_cards();

-- ----------------------------------------------------------------------------
-- 2. Friendly Result Screen Exit RPC (`public.leave_finished_friendly_room`)
--    - Marks leaving human `has_left = true` while preserving finished standings
--      for other friends still viewing the result screen / share card
--    - Immediately delegates host authority if the host leaves first
-- ----------------------------------------------------------------------------

create or replace function public.leave_finished_friendly_room(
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
  v_next_host_uid uuid;
  v_remaining_humans integer := 0;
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

  -- Strictly finished friendly online rooms ONLY (never modifies ranked match history)
  if v_room.status <> 'finished' or v_room.game_mode <> 'online' or v_room.is_ranked = true then
    return jsonb_build_object('left', true, 'mode', 'noop');
  end if;

  select * into v_player
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
    and is_bot = false
  for update;

  if not found then
    return jsonb_build_object('left', true, 'mode', 'not_member');
  end if;

  update public.players
  set
    has_left = true,
    is_sitting_out = true
  where id = v_player.id;

  select count(*)
  into v_remaining_humans
  from public.players
  where room_id = p_room_id
    and is_bot = false
    and user_id is not null
    and has_left = false;

  if v_room.host_user_id = v_uid and v_remaining_humans > 0 then
    select p.user_id
    into v_next_host_uid
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
      and p.has_left = false
    order by p.seat_index asc
    limit 1;

    if v_next_host_uid is not null then
      update public.rooms
      set
        host_user_id = v_next_host_uid,
        updated_at = now()
      where id = p_room_id;

      return jsonb_build_object(
        'left', true,
        'mode', 'finished_host_transferred',
        'host_user_id', v_next_host_uid,
        'remaining_humans', v_remaining_humans
      );
    end if;
  end if;

  return jsonb_build_object(
    'left', true,
    'mode', case when v_remaining_humans = 0 then 'finished_room_empty' else 'finished_left' end,
    'remaining_humans', v_remaining_humans
  );
end;
$$;

revoke all on function public.leave_finished_friendly_room(uuid) from public, anon;
grant execute on function public.leave_finished_friendly_room(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Return Finished Friendly Room to Waiting Lobby RPC
--    (`public.return_friendly_room_to_waiting`)
--    - Strictly private friendly online rooms (`game_mode = 'online' AND is_ranked = false`)
--    - Preserves room ID, room code, remaining human members, and invited AI bots
--    - Removes humans who explicitly left (`has_left = true`), delegates host if host left
--    - Resets all game/hand/pot/community_cards/awards/player stacks cleanly to waiting state
--    - Purges all previous game hand_decks / player_hole_cards / hand_settlements / stats
--    - Idempotent when multiple friends click [대기실로 돌아가기] simultaneously
-- ----------------------------------------------------------------------------

create or replace function public.return_friendly_room_to_waiting(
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
  v_caller public.players%rowtype;
  v_next_host_uid uuid;
  v_next_host_nick text;
  v_host_transferred boolean := false;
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
    raise exception 'FRIENDLY_ONLY';
  end if;

  select * into v_caller
  from public.players
  where room_id = p_room_id
    and user_id = v_uid
    and is_bot = false
  for update;

  if not found then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  -- Idempotent: another friend already returned this room to waiting lobby
  if v_room.status = 'waiting' then
    return jsonb_build_object(
      'ok', true,
      'already_waiting', true,
      'room_id', p_room_id,
      'host_user_id', v_room.host_user_id
    );
  end if;

  if v_room.status <> 'finished' then
    raise exception 'ROOM_NOT_FINISHED';
  end if;

  -- Purge all previous-game hand history, decks, cards, settlements & ephemeral stats
  delete from public.hand_decks where room_id = p_room_id;
  delete from public.player_hole_cards where room_id = p_room_id;
  delete from public.hand_settlements where room_id = p_room_id;
  delete from public.room_match_stats where room_id = p_room_id;
  delete from public.hand_action_events where room_id = p_room_id;

  -- Remove other human players who explicitly left before returning to waiting lobby
  delete from public.players
  where room_id = p_room_id
    and is_bot = false
    and has_left = true
    and user_id <> v_uid;

  -- Ensure host_user_id belongs to a present remaining human (delegate if original host left)
  if exists (
    select 1
    from public.players
    where room_id = p_room_id
      and is_bot = false
      and user_id = v_room.host_user_id
  ) then
    v_next_host_uid := v_room.host_user_id;
  else
    select p.user_id, p.nickname
    into v_next_host_uid, v_next_host_nick
    from public.players p
    where p.room_id = p_room_id
      and p.is_bot = false
      and p.user_id is not null
    order by p.seat_index asc
    limit 1;

    v_host_transferred := true;
  end if;

  -- Reset all staying participants (existing humans + invited AI bots) to fresh waiting defaults
  update public.players
  set
    chips = 1000,
    hand_start_chips = 1000,
    current_bet = 0,
    total_hand_bet = 0,
    is_folded = false,
    is_all_in = false,
    has_acted = false,
    is_eliminated = false,
    finish_rank = null,
    consecutive_timeouts = 0,
    is_sitting_out = false,
    has_left = false,
    lp_before = null,
    lp_delta = null,
    lp_after = null,
    newly_unlocked_badges = '{}'::text[],
    earned_god_eye_ticket = false,
    god_eye_ticket_capped = false
  where room_id = p_room_id;

  -- Reset room to waiting state (preserving room code, game_mode, timer settings)
  update public.rooms
  set
    host_user_id = v_next_host_uid,
    status = 'waiting',
    hand_number = 0,
    street = 'preflop',
    pot = 0,
    current_bet = 0,
    min_raise = 10,
    dealer_seat = 0,
    current_turn_seat = null,
    last_aggressor_seat = null,
    community_cards = '{}'::text[],
    turn_deadline_at = null,
    solo_active_hands = 0,
    finish_reason = null,
    street_raise_count = 0,
    all_in_before_river = false,
    session_awards = null,
    last_action_text = case
      when v_host_transferred and v_next_host_nick is not null
        then '대기실로 복귀했습니다 · ' || v_next_host_nick || '님이 새 방장이 되었습니다.'
      else v_caller.nickname || '님이 대기실로 복귀했습니다.'
    end,
    version = version + 1,
    updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'ok', true,
    'already_waiting', false,
    'room_id', p_room_id,
    'host_user_id', v_next_host_uid,
    'host_transferred', v_host_transferred
  );
end;
$$;

revoke all on function public.return_friendly_room_to_waiting(uuid) from public, anon;
grant execute on function public.return_friendly_room_to_waiting(uuid) to authenticated;
