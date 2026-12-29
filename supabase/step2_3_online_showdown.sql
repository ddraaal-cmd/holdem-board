-- ============================================================================
-- Step 2-3: Online Showdown Card Reveal, Atomic Settlement & All-In Runout
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (Step 2-1 SQL 실행 이후 적용; 중복 실행해도 안전합니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Confirm total_hand_bet column on public.players (cumulative hand bet)
-- ----------------------------------------------------------------------------

alter table public.players
  add column if not exists total_hand_bet integer not null default 0 check (total_hand_bet >= 0);

-- ----------------------------------------------------------------------------
-- 2. Settlement history & idempotency table: public.hand_settlements
-- ----------------------------------------------------------------------------

create table if not exists public.hand_settlements (
  room_id uuid not null references public.rooms(id) on delete cascade,
  hand_number integer not null check (hand_number >= 1),
  settlement_type text not null check (settlement_type in ('fold_win', 'showdown')),
  result_json jsonb not null,
  created_at timestamptz not null default now(),
  primary key (room_id, hand_number)
);

alter table public.hand_settlements enable row level security;

-- Only SELECT for room members; INSERT/UPDATE/DELETE are strictly blocked from clients
revoke all on table public.hand_settlements from public, anon, authenticated;
grant select on table public.hand_settlements to authenticated;

drop policy if exists "Room members can view hand settlements" on public.hand_settlements;
create policy "Room members can view hand settlements"
  on public.hand_settlements
  for select
  to authenticated
  using (private.is_room_member(room_id));

-- Enable Realtime on hand_settlements so all clients receive settlement results immediately
alter table public.hand_settlements replica identity full;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'hand_settlements'
  ) then
    alter publication supabase_realtime add table public.hand_settlements;
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Update cleanup trigger to also clear hand_settlements on game restart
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
-- 4. RPC 1: reveal_showdown_cards(p_room_id uuid)
--    Reveals ONLY non-folded contenders when 2+ players remain (folded cards stay hidden!)
-- ----------------------------------------------------------------------------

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

  -- Count surviving non-folded players
  select count(*)
  into v_contender_count
  from public.players
  where room_id = p_room_id
    and is_eliminated = false
    and is_folded = false;

  -- Fold-win (<= 1 survivor): NEVER reveal any hole cards
  if v_contender_count <= 1 then
    return false;
  end if;

  -- Reveal strictly non-folded contenders; folded players remain is_revealed = false permanently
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

  -- Bump rooms.updated_at so Realtime notifies all clients to re-fetch newly revealed hole cards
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

-- ----------------------------------------------------------------------------
-- 5. RPC 2: settle_online_hand(...)
--    Idempotent + Server-side Zero-Sum Guard + Atomic Chip Update & Eliminations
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
  v_uid uuid := auth.uid();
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

  if p_settlement_type not in ('fold_win', 'showdown') then
    raise exception 'INVALID_SETTLEMENT_TYPE';
  end if;

  -- Lock room row to prevent double settlement from concurrent clients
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

  -- Idempotency: if (room_id, hand_number) is already settled, return existing result untouched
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

  -- Server-side Zero-Sum Guard: verify total_hand_bet sum === room.pot === sum(p_total_returns)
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

  -- 1. Atomically credit chips and clear per-hand bet trackers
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

  -- 2. Process eliminations (chips = 0) with exact Phase 1 hand_start_chips tie-breaking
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

  -- 3. Record settlement & update room state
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

revoke all on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb) from public, anon;
grant execute on function public.settle_online_hand(uuid, integer, text, jsonb, jsonb) to authenticated;
