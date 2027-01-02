-- ============================================================================
-- Step 4-9: Friendly-Only Selectable Turn Timer (25s / 45s Default / 60s)
--
-- Scope & Isolation:
--   - Applies STRICTLY to Friendly online rooms (`game_mode = 'online' AND is_ranked = false`).
--   - Official Ranked rooms (`is_ranked = true`) remain 100% locked at 25 seconds.
--   - Offline chip board rooms (`game_mode = 'offline'`) remain 100% untimed (`NULL`).
--   - Leaves AI God's Eye, friendly chat, ranked matchmaking/LP, and all gameplay
--     countdown RPCs (`commit_game_state`, `handle_turn_timeout`, `execute_bot_turn`,
--     `auto_start_next_hand`, `leave_online_room`, `toggle_sit_out`) untouched —
--     all of which already calculate `turn_deadline_at` dynamically from `rooms.turn_timer_seconds`.
--
-- What This Migration Does:
--   1. Legacy DB Compatibility Backfill:
--      Safely backfills any existing legacy `game_mode = 'online'` rows with
--      `turn_timer_seconds IS NULL` to `25` seconds before attaching update guards.
--   2. Pure Resolver Helper (`private.resolve_room_turn_timer_seconds`):
--      - offline -> NULL
--      - ranked  -> 25
--      - friendly NULL (legacy) -> 25
--      - friendly in (25, 45, 60) -> exact value
--      - friendly other invalid value -> 45
--   3. Upgrade `private.enforce_room_mode_defaults()` Trigger (`BEFORE INSERT OR UPDATE`):
--      - On INSERT:
--        * offline -> `turn_timer_seconds = NULL`, `turn_deadline_at = NULL`, `is_ranked = false`
--        * ranked  -> `turn_timer_seconds = 25` (hard-locked)
--        * friendly -> allows `25`, `45`, `60`; any other value (including NULL) falls back to `45`
--      - On UPDATE:
--        * offline -> stays `NULL`
--        * ranked  -> stays `25` (blocks any client attempt to alter ranked timer)
--        * friendly -> only host in `status = 'waiting'` may change `turn_timer_seconds`
--          (validated to `25 | 45 | 60`, invalid falls back to `45`); locked once game starts.
--          Legacy NULL rows auto-resolve safely to `25`.
--   4. Host-Only Waiting Lobby RPC:
--      `public.update_friendly_room_turn_timer(p_room_id uuid, p_turn_timer_seconds integer)`
--      - Atomically validates host + friendly + waiting status and updates `rooms.turn_timer_seconds`
--        so all waiting clients sync immediately via Realtime.
--   5. Safe Read-Only Invite Preview RPC:
--      `public.get_friendly_room_invite_info(p_code text)`
--      - Allows invited visitors (`anon` & `authenticated`) to preview a friendly room's
--        turn timer setting & seat count by exact 6-char code without exposing ranked rooms,
--        offline rooms, user IDs, or nicknames.
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Legacy Online Rooms NULL Backfill (safe 25s backward compatibility)
-- ----------------------------------------------------------------------------

alter table public.rooms
  add column if not exists turn_timer_seconds integer null;

update public.rooms
set turn_timer_seconds = 25
where game_mode = 'online'
  and turn_timer_seconds is null;

-- ----------------------------------------------------------------------------
-- 2. Immutable Resolver Helper (`private.resolve_room_turn_timer_seconds`)
-- ----------------------------------------------------------------------------

create or replace function private.resolve_room_turn_timer_seconds(
  p_game_mode text,
  p_is_ranked boolean,
  p_turn_timer_seconds integer
)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case
    when p_game_mode <> 'online' then null
    when coalesce(p_is_ranked, false) = true then 25
    when p_turn_timer_seconds is null then 25
    when p_turn_timer_seconds in (25, 45, 60) then p_turn_timer_seconds
    else 45
  end;
$$;

revoke all on function private.resolve_room_turn_timer_seconds(text, boolean, integer) from public, anon;
grant execute on function private.resolve_room_turn_timer_seconds(text, boolean, integer) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Upgrade `private.enforce_room_mode_defaults()` (`BEFORE INSERT OR UPDATE`)
--    - Ranked (`is_ranked = true`): ALWAYS hard-locked to 25s
--    - Offline (`game_mode = 'offline'`): ALWAYS untimed (`NULL`)
--    - Friendly (`game_mode = 'online' AND is_ranked = false`):
--      * INSERT: allows `25`, `45`, `60`; falls back any other/NULL value to `45`
--      * UPDATE: allows change ONLY by host while `status = 'waiting'`, validated to `25 | 45 | 60` (fallback `45`)
-- ----------------------------------------------------------------------------

create or replace function private.enforce_room_mode_defaults()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_jwt_role text;
begin
  if new.game_mode <> 'online' then
    new.turn_timer_seconds := null;
    new.turn_deadline_at := null;
    new.is_ranked := false;
    return new;
  end if;

  -- Official Ranked rooms: strictly locked at 25s on BOTH INSERT and UPDATE
  if coalesce(new.is_ranked, false) = true then
    new.turn_timer_seconds := 25;
    return new;
  end if;

  -- Friendly online rooms (`game_mode = 'online' AND is_ranked = false`)
  if tg_op = 'INSERT' then
    if new.turn_timer_seconds in (25, 45, 60) then
      new.turn_timer_seconds := new.turn_timer_seconds;
    else
      new.turn_timer_seconds := 45;
    end if;
    return new;
  end if;

  -- TG_OP = 'UPDATE'
  if new.turn_timer_seconds is distinct from old.turn_timer_seconds then
    -- Lock turn timer once the match is playing or finished (preserve legacy NULL -> 25)
    if old.status <> 'waiting' then
      new.turn_timer_seconds := private.resolve_room_turn_timer_seconds(
        old.game_mode,
        old.is_ranked,
        old.turn_timer_seconds
      );
      return new;
    end if;

    -- Prevent non-host authenticated clients from tampering directly via Data API
    v_uid := (select auth.uid());
    v_jwt_role := coalesce(
      (select auth.jwt()) ->> 'role',
      pg_catalog.current_setting('request.jwt.claim.role', true),
      ''
    );

    if v_jwt_role <> 'service_role' and v_uid is not null and old.host_user_id <> v_uid then
      raise exception 'TIMER_HOST_ONLY';
    end if;

    if new.turn_timer_seconds in (25, 45, 60) then
      new.turn_timer_seconds := new.turn_timer_seconds;
    else
      new.turn_timer_seconds := 45;
    end if;
  elsif new.turn_timer_seconds is null then
    -- Legacy NULL row safety net during normal updates
    new.turn_timer_seconds := 25;
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_room_mode_defaults() from public, anon, authenticated;

drop trigger if exists trg_enforce_room_mode_defaults on public.rooms;
create trigger trg_enforce_room_mode_defaults
  before insert or update on public.rooms
  for each row
  execute function private.enforce_room_mode_defaults();

-- ----------------------------------------------------------------------------
-- 4. Host-Only Waiting Lobby RPC: `public.update_friendly_room_turn_timer`
-- ----------------------------------------------------------------------------

create or replace function public.update_friendly_room_turn_timer(
  p_room_id uuid,
  p_turn_timer_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room public.rooms%rowtype;
  v_effective_timer integer;
  v_new_version integer;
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

  -- Strictly private Friendly online rooms ONLY (Ranked 25s & Offline untimed are immutable)
  if v_room.game_mode <> 'online' or coalesce(v_room.is_ranked, false) = true then
    raise exception 'TIMER_FRIENDLY_ONLY';
  end if;

  if v_room.host_user_id <> v_uid then
    raise exception 'TIMER_HOST_ONLY';
  end if;

  if v_room.status <> 'waiting' then
    raise exception 'TIMER_WAITING_ONLY';
  end if;

  if not exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_uid
      and p.is_bot = false
  ) then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  -- Allowed values: strictly 25, 45, 60; fallback invalid input to 45
  v_effective_timer := case
    when p_turn_timer_seconds in (25, 45, 60) then p_turn_timer_seconds
    else 45
  end;

  if v_room.turn_timer_seconds = v_effective_timer then
    return jsonb_build_object(
      'ok', true,
      'room_id', p_room_id,
      'turn_timer_seconds', v_effective_timer,
      'version', v_room.version,
      'unchanged', true
    );
  end if;

  update public.rooms
  set
    turn_timer_seconds = v_effective_timer,
    last_action_text = '턴 제한 시간이 ' || v_effective_timer::text || '초로 변경되었습니다.',
    version = version + 1,
    updated_at = pg_catalog.now()
  where id = p_room_id
  returning version into v_new_version;

  return jsonb_build_object(
    'ok', true,
    'room_id', p_room_id,
    'turn_timer_seconds', v_effective_timer,
    'version', v_new_version,
    'unchanged', false
  );
end;
$$;

revoke all on function public.update_friendly_room_turn_timer(uuid, integer) from public, anon;
grant execute on function public.update_friendly_room_turn_timer(uuid, integer) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Safe Read-Only Invite Preview RPC: `public.get_friendly_room_invite_info`
--    - Exposes ONLY public waiting/playing status, resolved turn timer, and
--      seat count for exact 6-char Friendly online room codes.
--    - Ranked & Offline rooms ALWAYS return `{ found: false }` (zero leakage).
-- ----------------------------------------------------------------------------

create or replace function public.get_friendly_room_invite_info(
  p_code text
)
returns jsonb
language plpgsql
security definer
stable
set search_path = ''
as $$
declare
  v_clean_code text := upper(trim(coalesce(p_code, '')));
  v_room public.rooms%rowtype;
  v_player_count integer := 0;
  v_effective_timer integer;
begin
  if char_length(v_clean_code) <> 6 then
    return jsonb_build_object('found', false);
  end if;

  select * into v_room
  from public.rooms r
  where r.code = v_clean_code
    and r.game_mode = 'online'
    and coalesce(r.is_ranked, false) = false
  limit 1;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  select count(*)::integer
  into v_player_count
  from public.players p
  where p.room_id = v_room.id;

  v_effective_timer := private.resolve_room_turn_timer_seconds(
    v_room.game_mode,
    v_room.is_ranked,
    v_room.turn_timer_seconds
  );

  return jsonb_build_object(
    'found', true,
    'code', v_room.code,
    'status', v_room.status,
    'turn_timer_seconds', v_effective_timer,
    'player_count', v_player_count,
    'max_players', 6
  );
end;
$$;

revoke all on function public.get_friendly_room_invite_info(text) from public;
grant execute on function public.get_friendly_room_invite_info(text) to anon, authenticated;
