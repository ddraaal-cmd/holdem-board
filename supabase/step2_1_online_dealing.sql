-- ============================================================================
-- Step 2-1: Online Mode Private Hole Cards & Server-Side 52-Card Dealing
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (이미 적용된 컬럼/테이블/함수가 있어도 안전하게 재실행 가능합니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend public.rooms with game_mode & community_cards
-- ----------------------------------------------------------------------------

alter table public.rooms
  add column if not exists game_mode text not null default 'offline'
  check (game_mode in ('offline', 'online'));

alter table public.rooms
  add column if not exists community_cards text[] not null default '{}'::text[];

-- ----------------------------------------------------------------------------
-- 2. Private table: public.hand_decks (100% blocked from client access)
-- ----------------------------------------------------------------------------

create table if not exists public.hand_decks (
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null check (hand_number >= 1),
  deck text[] not null,
  created_at timestamptz not null default now(),
  primary key (room_id, hand_number)
);

alter table public.hand_decks enable row level security;

-- Revoke all privileges and intentionally define NO RLS policies for anon/authenticated
revoke all on table public.hand_decks from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Private-per-user table: public.player_hole_cards
-- ----------------------------------------------------------------------------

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

-- Only SELECT is granted to authenticated; INSERT/UPDATE/DELETE are blocked for clients
revoke all on table public.player_hole_cards from public, anon, authenticated;
grant select on table public.player_hole_cards to authenticated;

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

-- ----------------------------------------------------------------------------
-- 4. Update commit_game_state to auto-clear community_cards on new hand / reset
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
-- 5. RPC 1: deal_online_hand(p_room_id uuid)
--    Server-side unbiased 52-card shuffle & hole card distribution (idempotent)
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

  -- Lock room row to prevent concurrent double-dealing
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

  -- Idempotency: if deck already exists for this hand, do nothing
  if exists (
    select 1
    from public.hand_decks
    where room_id = p_room_id
      and hand_number = v_room.hand_number
  ) then
    return false;
  end if;

  -- Unbiased CSPRNG shuffle of standard 52-card deck (Ranks: 2..9,T,J,Q,K,A / Suits: s,h,d,c)
  select array_agg(r || s order by gen_random_uuid())
  into v_deck
  from unnest(array['2','3','4','5','6','7','8','9','T','J','Q','K','A']) as r
  cross join unnest(array['s','h','d','c']) as s;

  -- Deal 2 hole cards to each surviving player (including players all-in on blinds)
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

  -- Reset community_cards and bump updated_at so Realtime triggers hole card fetch on all clients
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

-- ----------------------------------------------------------------------------
-- 6. RPC 2: deal_community_cards(p_room_id uuid, p_target_street text)
--    Reveals flop (3), turn (+1), or river (+1) strictly once per street
-- ----------------------------------------------------------------------------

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

  -- Lock room row to prevent concurrent duplicate community card opens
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

-- ----------------------------------------------------------------------------
-- 7. Cleanup trigger when restarting a finished room for a fresh game
-- ----------------------------------------------------------------------------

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
