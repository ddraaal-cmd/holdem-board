-- ============================================================================
-- Step 3-4: Nickname 7-Day Cooldown, Global Uniqueness & Active-Game Guard
--           (Zero-Trust Server RPC + Existing Duplicate Safe Cleanup)
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요.
-- (Step 3-3 적용 이후 실행; 중복 실행해도 안전합니다.)
-- (기존 player_profiles / ranked_queue / settle_online_hand / settle_ranked_room_lp
--  Zero-Trust 보안 잠금은 모두 유지됩니다.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Extension: player_profiles.nickname_updated_at
-- ----------------------------------------------------------------------------

alter table public.player_profiles
  add column if not exists nickname_updated_at timestamptz null;

-- ----------------------------------------------------------------------------
-- 2. Safe Deduplication of Existing Nicknames BEFORE Unique Index Creation
--    - Keeps the earliest created row (created_at ASC, user_id ASC) intact
--    - Appends collision-free short suffix (_1, _2, ...) to any duplicate rows
-- ----------------------------------------------------------------------------

do $$
declare
  v_dup record;
  v_base text;
  v_suffix integer;
  v_candidate text;
begin
  for v_dup in
    select user_id, nickname
    from (
      select
        user_id,
        nickname,
        row_number() over (
          partition by lower(btrim(nickname))
          order by created_at asc, user_id asc
        ) as rn
      from public.player_profiles
    ) ranked
    where rn > 1
    order by user_id asc
  loop
    v_base := left(btrim(coalesce(v_dup.nickname, '')), 15);
    if char_length(v_base) < 1 then
      v_base := 'Player';
    end if;

    v_suffix := 1;
    loop
      v_candidate := v_base || '_' || v_suffix::text;
      exit when not exists (
        select 1
        from public.player_profiles pp
        where pp.user_id <> v_dup.user_id
          and lower(btrim(pp.nickname)) = lower(btrim(v_candidate))
      );
      v_suffix := v_suffix + 1;
    end loop;

    update public.player_profiles
    set
      nickname = v_candidate,
      updated_at = now()
    where user_id = v_dup.user_id;
  end loop;
end $$;

-- Case- and whitespace-insensitive unique index on nickname
create unique index if not exists idx_player_profiles_nickname_unique
  on public.player_profiles (lower(btrim(nickname)));

-- ----------------------------------------------------------------------------
-- 3. Re-Verify Strict RLS & Grants on public.player_profiles
--    - Authenticated can ONLY SELECT (client direct INSERT/UPDATE/DELETE blocked)
--    - Nickname changes are permitted exclusively via public.update_nickname()
-- ----------------------------------------------------------------------------

alter table public.player_profiles enable row level security;

revoke all on table public.player_profiles from public, anon, authenticated;
grant select on table public.player_profiles to authenticated;
grant select, insert, update, delete on table public.player_profiles to service_role;

do $$
declare
  v_pol record;
begin
  for v_pol in
    select policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'player_profiles'
      and cmd <> 'SELECT'
  loop
    execute format('drop policy if exists %I on public.player_profiles;', v_pol.policyname);
  end loop;
end $$;

drop policy if exists "Authenticated users can view player profiles" on public.player_profiles;
create policy "Authenticated users can view player profiles"
  on public.player_profiles
  for select
  to authenticated
  using (true);

-- ----------------------------------------------------------------------------
-- 4. Zero-Trust Server RPC: public.update_nickname(p_nickname text)
--    - 2~12 chars (after btrim), rejects whitespace-only & control characters
--    - Blocks during waiting ranked_queue OR active waiting/playing rooms (IN_ACTIVE_GAME)
--    - Enforces 7-day cooldown once nickname_updated_at IS NOT NULL (COOLDOWN_ACTIVE)
--      (First-time setup when nickname_updated_at IS NULL is allowed immediately
--       and records nickname_updated_at = now())
--    - Enforces case-/whitespace-insensitive uniqueness (DUPLICATE_NICKNAME)
-- ----------------------------------------------------------------------------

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
    return jsonb_build_object(
      'ok', false,
      'error', 'AUTH_REQUIRED'
    );
  end if;

  -- 1. Length (2..12) & control-character / blank validation
  if char_length(v_clean) < 2
    or char_length(v_clean) > 12
    or v_clean ~ '[[:cntrl:]]'
    or regexp_replace(v_clean, '[[:space:]]+', '', 'g') = '' then
    return jsonb_build_object(
      'ok', false,
      'error', 'INVALID_NICKNAME'
    );
  end if;

  -- 2. Block ONLY while actively waiting in ranked matchmaking queue (last_seen_at within 20s)
  --    Clean caller's stale >20s ghost row first so crashed tabs never cause false blocks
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
    return jsonb_build_object(
      'ok', false,
      'error', 'IN_ACTIVE_GAME'
    );
  end if;

  -- 3A. Official Ranked Room (is_ranked = true):
  --     Strictly block while in waiting/playing and not yet eliminated (prevents abandon + rename)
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
    return jsonb_build_object(
      'ok', false,
      'error', 'IN_ACTIVE_GAME'
    );
  end if;

  -- 3B. Friendly / Offline Room (is_ranked = false):
  --     Block ONLY when actively seated in a live, recently updated playing room
  --     (never lock lobby users due to abandoned waiting rooms, departed rooms, or stale rooms)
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
    return jsonb_build_object(
      'ok', false,
      'error', 'IN_ACTIVE_GAME'
    );
  end if;

  -- 4. Lock caller's profile row and enforce 7-day cooldown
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

  -- Prevent accidentally consuming a 7-day cooldown when nickname is unchanged
  if v_has_profile
    and v_profile.nickname_updated_at is not null
    and btrim(v_profile.nickname) = v_clean then
    return jsonb_build_object(
      'ok', false,
      'error', 'SAME_NICKNAME'
    );
  end if;

  -- 5. Check global case-/whitespace-insensitive uniqueness (excluding self)
  if exists (
    select 1
    from public.player_profiles pp
    where pp.user_id <> v_uid
      and lower(btrim(pp.nickname)) = lower(v_clean)
  ) then
    return jsonb_build_object(
      'ok', false,
      'error', 'DUPLICATE_NICKNAME'
    );
  end if;

  -- 6. Commit nickname & record nickname_updated_at = now() (race-safe)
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
      return jsonb_build_object(
        'ok', false,
        'error', 'DUPLICATE_NICKNAME'
      );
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

-- ----------------------------------------------------------------------------
-- 5. Harden Existing Profile Writers So They NEVER Bypass Cooldown or Collide
-- ----------------------------------------------------------------------------

-- A. ensure_player_profile: initialize once (1,000 LP, nickname_updated_at = NULL);
--    NEVER overwrite an existing user's nickname (changes must go via update_nickname)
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

-- B. join_ranked_queue: always use authoritative player_profiles.nickname & LP;
--    never silently overwrite an existing profile's nickname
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

-- C. settle_ranked_room_lp: guard fallback profile creation against unique nickname index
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
  -- Lock room row FOR UPDATE (re-entrant when called from settle_online_hand / forfeit helper)
  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    return jsonb_build_object('settled', false, 'reason', 'ROOM_NOT_FOUND');
  end if;

  -- Strictly online ranked finished rooms ONLY, and strictly ONCE (idempotent)
  if v_room.status <> 'finished' then
    return jsonb_build_object('settled', false, 'reason', 'ROOM_NOT_FINISHED');
  end if;

  if v_room.is_ranked <> true or v_room.game_mode <> 'online' then
    return jsonb_build_object('settled', false, 'reason', 'NOT_RANKED_ONLINE_ROOM');
  end if;

  if v_room.lp_settled = true then
    return jsonb_build_object('settled', false, 'reason', 'ALREADY_SETTLED');
  end if;

  -- Ensure every participant has a player_profiles row (collision-safe against unique nickname index)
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

  -- Lock all participant profiles in deterministic user_id ASC order to prevent deadlocks
  perform 1
  from public.player_profiles pp
  where pp.user_id in (
    select p.user_id
    from public.players p
    where p.room_id = p_room_id
  )
  order by pp.user_id asc
  for update;

  -- Resolve strict unique 1..6 rankings and apply 2/2/2 LP adjustments atomically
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

  -- Clean up matched queue entries for this finished room so players can re-queue immediately
  delete from public.ranked_queue
  where matched_room_id = p_room_id
    and status = 'matched';

  return jsonb_build_object(
    'settled', true,
    'settled_players', v_settled_count
  );
end;
$$;

-- Re-assert Zero-Trust lock: clients (anon/authenticated) CANNOT execute LP settlement directly
revoke all on function public.settle_ranked_room_lp(uuid) from public, anon, authenticated;
grant execute on function public.settle_ranked_room_lp(uuid) to service_role;
