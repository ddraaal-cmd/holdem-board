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
