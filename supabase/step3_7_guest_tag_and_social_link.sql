-- ============================================================================
-- Step 3-7: Guest `#Tag` Instant Entry & Kakao/Google Social Link Promotion
--           1) `public.create_guest_nickname(p_base_name text)`
--              - Anonymous guests ONLY -> appends random `#1000..#9999` tag
--                (up to 10 collision retries -> 0% duplicate friction)
--           2) `public.promote_linked_nickname(p_custom_nickname text default null)`
--              - Linked permanent members ONLY -> strips `#tag` & promotes to pure
--                unique nickname without triggering 7-day cooldown; returns
--                `{ status: 'conflict', attempted_nickname }` cleanly if taken
--           3) Hardened `public.update_nickname(p_nickname text)` & `ensure_player_profile`
--              - Preserves 7-day cooldown & active-game guards 100%
--              - Blocks guests from claiming `#`-less pure nicknames
--              - Blocks `#` characters inside base/permanent nicknames
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- 주의:
--   - `settle-hand` Edge Function 변경 없음 (재배포 불필요)
--   - 미접속 게스트 회수용 `pg_cron` 없음 (게스트는 `#태그`만 사용)
--   - 기존 `player_profiles` Zero-Trust RLS & 7일 쿨타임·게임 중 변경 차단 100% 유지
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Private Auth & Nickname Validation Helpers (NEVER client-callable)
-- ----------------------------------------------------------------------------

-- Determines whether a user is still an unlinked anonymous guest.
-- Checks BOTH `auth.users.is_anonymous` AND absence of Kakao/Google identities
-- for defense-in-depth across Supabase Auth versions.
create or replace function private.is_auth_user_anonymous(p_uid uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select coalesce((
    select
      coalesce(u.is_anonymous, false)
      and not exists (
        select 1
        from auth.identities i
        where i.user_id = p_uid
          and i.provider in ('kakao', 'google')
      )
    from auth.users u
    where u.id = p_uid
  ), true);
$$;

-- Validates base/pure nickname rules:
--   * 2..12 chars after btrim
--   * no control chars, no whitespace-only
--   * '#' character strictly forbidden
--   * basic reserved / profanity filter
create or replace function private.validate_base_nickname(p_raw text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_clean text := pg_catalog.btrim(coalesce(p_raw, ''));
  v_lower text;
  v_compact text;
  v_blocked text[] := array[
    'admin', 'administrator', 'moderator', 'system', 'support',
    '운영자', '관리자', '어드민', '포켓아레나', 'pocketarena',
    '시발', '씨발', '개새끼', '병신', '지랄', '존나', '좆', '창녀', '느금마',
    'fuck', 'shit', 'bitch', 'asshole'
  ];
  v_word text;
begin
  if pg_catalog.position('#' in v_clean) > 0 then
    return 'HASH_NOT_ALLOWED';
  end if;

  if pg_catalog.char_length(v_clean) < 2
    or pg_catalog.char_length(v_clean) > 12
    or v_clean ~ '[[:cntrl:]]'
    or pg_catalog.regexp_replace(v_clean, '[[:space:]]+', '', 'g') = '' then
    return 'INVALID_NICKNAME';
  end if;

  v_lower := pg_catalog.lower(v_clean);
  v_compact := pg_catalog.regexp_replace(v_lower, '[[:space:]_.-]+', '', 'g');

  foreach v_word in array v_blocked loop
    if pg_catalog.position(v_word in v_lower) > 0
      or pg_catalog.position(v_word in v_compact) > 0 then
      return 'FORBIDDEN_NICKNAME';
    end if;
  end loop;

  return 'OK';
end;
$$;

revoke all on function private.is_auth_user_anonymous(uuid) from public, anon, authenticated;
revoke all on function private.validate_base_nickname(text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. RPC #1: public.create_guest_nickname(p_base_name text)
--    - Anonymous guests ONLY (`auth.users.is_anonymous = true`)
--    - Appends random 4-digit `#1000..#9999` tag (up to 10 retries -> 0% conflict)
--    - Guests NEVER occupy pure `#`-less nicknames!
-- ----------------------------------------------------------------------------

create or replace function public.create_guest_nickname(
  p_base_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_base text := btrim(coalesce(p_base_name, ''));
  v_val text;
  v_profile public.player_profiles%rowtype;
  v_has_profile boolean := false;
  v_attempt integer;
  v_tag integer;
  v_candidate text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'AUTH_REQUIRED');
  end if;

  if not private.is_auth_user_anonymous(v_uid) then
    return jsonb_build_object('ok', false, 'error', 'NOT_GUEST_USER');
  end if;

  v_val := private.validate_base_nickname(v_base);
  if v_val <> 'OK' then
    return jsonb_build_object('ok', false, 'error', v_val);
  end if;

  select * into v_profile
  from public.player_profiles
  where user_id = v_uid
  for update;

  v_has_profile := found;

  -- If guest already created a profile with a cooldown timestamp, delegate to update_nickname
  if v_has_profile and v_profile.nickname_updated_at is not null then
    return public.update_nickname(v_base);
  end if;

  -- Generate collision-free `base#1000..#9999` (max 10 retries)
  for v_attempt in 1..10 loop
    v_tag := 1000 + floor(random() * 9000)::integer;
    v_candidate := v_base || '#' || v_tag::text;

    begin
      if v_has_profile then
        update public.player_profiles
        set
          nickname = v_candidate,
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
          v_candidate,
          1000,
          null, -- Initial guest entry does not start a 7-day lock before social linking
          v_now,
          v_now
        )
        returning * into v_profile;
      end if;

      return jsonb_build_object(
        'ok', true,
        'nickname', v_profile.nickname,
        'nickname_updated_at', v_profile.nickname_updated_at,
        'profile', to_jsonb(v_profile)
      );
    exception
      when unique_violation then
        -- Retry with a fresh random 4-digit tag
        null;
    end;
  end loop;

  return jsonb_build_object('ok', false, 'error', 'GUEST_TAG_GENERATION_FAILED');
end;
$$;

revoke all on function public.create_guest_nickname(text) from public, anon;
grant execute on function public.create_guest_nickname(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. RPC #2: public.promote_linked_nickname(p_custom_nickname text default null)
--    - Linked permanent members ONLY (`is_anonymous = false`)
--    - Automatically strips `#1234` from guest nickname when p_custom_nickname IS NULL,
--      or promotes to `p_custom_nickname` when resolving a conflict / fresh OAuth login
--    - Does NOT get blocked by 7-day cooldown (initial promotion grace)
--    - Returns clean JSON `{ status: 'promoted' | 'conflict' | 'already_promoted', ... }`
--      WITHOUT throwing on conflict so UI opens the celebratory custom-name modal!
-- ----------------------------------------------------------------------------

create or replace function public.promote_linked_nickname(
  p_custom_nickname text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_profile public.player_profiles%rowtype;
  v_has_profile boolean := false;
  v_custom text := nullif(btrim(coalesce(p_custom_nickname, '')), '');
  v_candidate text;
  v_val text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'status', 'error', 'error', 'AUTH_REQUIRED');
  end if;

  if private.is_auth_user_anonymous(v_uid) then
    return jsonb_build_object('ok', false, 'status', 'error', 'error', 'SOCIAL_LINK_REQUIRED');
  end if;

  select * into v_profile
  from public.player_profiles
  where user_id = v_uid
  for update;

  v_has_profile := found;

  -- Idempotent: existing linked member already owns a pure `#`-less nickname
  if v_has_profile and position('#' in v_profile.nickname) = 0 then
    return jsonb_build_object(
      'ok', true,
      'status', 'already_promoted',
      'nickname', v_profile.nickname,
      'profile', to_jsonb(v_profile)
    );
  end if;

  -- Extract candidate pure nickname
  if v_custom is not null then
    v_candidate := v_custom;
  elsif v_has_profile then
    v_candidate := btrim(split_part(v_profile.nickname, '#', 1));
  else
    return jsonb_build_object(
      'ok', false,
      'status', 'conflict',
      'attempted_nickname', ''
    );
  end if;

  -- Validate pure nickname rules (no '#', 2..12 chars, no profanity)
  v_val := private.validate_base_nickname(v_candidate);
  if v_val <> 'OK' then
    -- If auto-promotion extracted an invalid legacy base, smoothly route to custom name modal
    if v_custom is null then
      return jsonb_build_object(
        'ok', false,
        'status', 'conflict',
        'attempted_nickname', v_candidate
      );
    end if;
    return jsonb_build_object(
      'ok', false,
      'status', 'invalid',
      'error', v_val,
      'attempted_nickname', v_candidate
    );
  end if;

  -- Case-/whitespace-insensitive uniqueness check against ALL other profiles
  if exists (
    select 1
    from public.player_profiles pp
    where pp.user_id <> v_uid
      and lower(btrim(pp.nickname)) = lower(v_candidate)
  ) then
    return jsonb_build_object(
      'ok', false,
      'status', 'conflict',
      'attempted_nickname', v_candidate
    );
  end if;

  -- Promote cleanly without triggering 7-day cooldown
  begin
    if v_has_profile then
      update public.player_profiles
      set
        nickname = v_candidate,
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
        v_candidate,
        1000,
        null,
        v_now,
        v_now
      )
      returning * into v_profile;
    end if;
  exception
    when unique_violation then
      return jsonb_build_object(
        'ok', false,
        'status', 'conflict',
        'attempted_nickname', v_candidate
      );
  end;

  return jsonb_build_object(
    'ok', true,
    'status', 'promoted',
    'nickname', v_profile.nickname,
    'profile', to_jsonb(v_profile)
  );
end;
$$;

revoke all on function public.promote_linked_nickname(text) from public, anon;
grant execute on function public.promote_linked_nickname(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Hardened public.update_nickname(p_nickname text)
--    - 100% preserves existing 7-day cooldown & active-game guards
--    - Forbids '#' character inside submitted nicknames
--    - Anonymous guests (`is_anonymous = true`) can NEVER claim a `#`-less pure
--      nickname (preserves their `#XXXX` guest tag or assigns a fresh 4-digit tag)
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
  v_val text;
  v_is_guest boolean;
  v_profile public.player_profiles%rowtype;
  v_has_profile boolean := false;
  v_in_queue boolean := false;
  v_in_ranked_room boolean := false;
  v_in_friendly_room boolean := false;
  v_next_available_at timestamptz;
  v_existing_tag text := null;
  v_candidate text;
  v_attempt integer;
  v_tag integer;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'AUTH_REQUIRED');
  end if;

  -- 1. Strict base validation (2..12 chars, no '#', no control chars, no profanity)
  v_val := private.validate_base_nickname(v_clean);
  if v_val <> 'OK' then
    return jsonb_build_object('ok', false, 'error', v_val);
  end if;

  v_is_guest := private.is_auth_user_anonymous(v_uid);

  -- 2. Block ONLY while actively waiting in ranked matchmaking queue (last_seen_at within 20s)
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

  -- 3A. Official Ranked Room active guard (prevents abandon + rename)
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

  -- 3B. Friendly / Offline Room live playing guard (never locks lobby users due to stale rooms)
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

  -- 5A. Anonymous Guest path: NEVER allow pure `#`-less nickname -> preserve/generate `#1000..#9999`
  if v_is_guest then
    if v_has_profile and position('#' in v_profile.nickname) > 0 then
      v_existing_tag := nullif(split_part(v_profile.nickname, '#', 2), '');
      if v_profile.nickname_updated_at is not null
        and lower(btrim(split_part(v_profile.nickname, '#', 1))) = lower(v_clean) then
        return jsonb_build_object('ok', false, 'error', 'SAME_NICKNAME');
      end if;
    end if;

    for v_attempt in 1..10 loop
      if v_attempt = 1 and v_existing_tag ~ '^[0-9]{4}$' then
        v_candidate := v_clean || '#' || v_existing_tag;
      else
        v_tag := 1000 + floor(random() * 9000)::integer;
        v_candidate := v_clean || '#' || v_tag::text;
      end if;

      begin
        if v_has_profile then
          update public.player_profiles
          set
            nickname = v_candidate,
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
            v_candidate,
            1000,
            v_now,
            v_now,
            v_now
          )
          returning * into v_profile;
        end if;

        return jsonb_build_object(
          'ok', true,
          'nickname', v_profile.nickname,
          'nickname_updated_at', v_profile.nickname_updated_at,
          'profile', to_jsonb(v_profile)
        );
      exception
        when unique_violation then
          null;
      end;
    end loop;

    return jsonb_build_object('ok', false, 'error', 'GUEST_TAG_GENERATION_FAILED');
  end if;

  -- 5B. Permanent Linked Member path: strictly pure unique nickname (NO '#')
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

-- ----------------------------------------------------------------------------
-- 5. Defense-in-Depth on ensure_player_profile:
--    Guests initialized via legacy fallback also receive `#1000..#9999` tag
--    and NEVER claim a pure `#`-less nickname!
-- ----------------------------------------------------------------------------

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
  v_raw text := btrim(coalesce(p_nickname, ''));
  v_base text := btrim(split_part(v_raw, '#', 1));
  v_is_guest boolean;
  v_profile public.player_profiles%rowtype;
  v_attempt integer;
  v_candidate text;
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

  if private.validate_base_nickname(v_base) <> 'OK' then
    raise exception 'INVALID_NICKNAME';
  end if;

  v_is_guest := private.is_auth_user_anonymous(v_uid);

  if v_is_guest then
    for v_attempt in 1..10 loop
      v_candidate := v_base || '#' || (1000 + floor(random() * 9000)::integer)::text;
      begin
        insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
        values (v_uid, v_candidate, 1000, null)
        returning * into v_profile;
        return v_profile;
      exception
        when unique_violation then
          select * into v_profile from public.player_profiles where user_id = v_uid;
          if found then return v_profile; end if;
      end;
    end loop;
    raise exception 'DUPLICATE_NICKNAME';
  end if;

  begin
    insert into public.player_profiles (user_id, nickname, lp, nickname_updated_at)
    values (v_uid, v_base, 1000, null)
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
