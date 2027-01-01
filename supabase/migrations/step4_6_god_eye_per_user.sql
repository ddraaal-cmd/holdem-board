-- ============================================================================
-- Step 4-6: Personalized Per-User AI God's Eye Reports `(room_id, user_id)`
--           & Matching `get_my_recent_matches` Join
--
-- Goals:
--   1. Upgrade `public.match_god_eye_reports` from room-shared `PK (room_id)`
--      to per-requester `PK (room_id, user_id)` so every player spending a
--      God's Eye coupon (both solo & multiplayer) gets their own personalized
--      report (>= 2 protagonist highlights) and isolated Private Storage audio
--      cache (`god-eye-audio/{room_id}/{user_id}/{highlight_id}.mp3`).
--   2. Backfill existing legacy rows cleanly from `public.god_eye_unlocks`
--      so previously unlocked reports remain 100% viewable for free.
--   3. Update `public.get_my_recent_matches(p_limit)` to join on
--      `(rep.room_id = m.room_id AND rep.user_id = v_uid)` preventing duplicate
--      rows in multiplayer when 2+ players unlock the same room.
--   4. Strictly preserve Zero-Trust RLS (`anon` blocked on all God's Eye tables
--      & RPCs; `consume_god_eye_access`/`refund_god_eye_access` remain
--      `service_role` only).
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- 1. Add `user_id` column to `public.match_god_eye_reports`
alter table public.match_god_eye_reports
  add column if not exists user_id uuid references auth.users(id) on delete cascade;

-- 2. Backfill existing legacy rows from `public.god_eye_unlocks` (earliest unlocker per room)
update public.match_god_eye_reports r
set user_id = sub.user_id
from (
  select distinct on (u.room_id)
    u.room_id,
    u.user_id
  from public.god_eye_unlocks u
  order by u.room_id, u.unlocked_at asc, u.id asc
) sub
where r.room_id = sub.room_id
  and r.user_id is null;

-- Fallback backfill from human seat in `public.players` if any legacy row had no unlock row
update public.match_god_eye_reports r
set user_id = sub.user_id
from (
  select distinct on (p.room_id)
    p.room_id,
    p.user_id
  from public.players p
  where p.is_bot = false
    and p.user_id is not null
  order by p.room_id, p.seat_index asc
) sub
where r.room_id = sub.room_id
  and r.user_id is null;

-- Clean up any truly orphaned legacy row without a valid human owner
delete from public.match_god_eye_reports
where user_id is null;

alter table public.match_god_eye_reports
  alter column user_id set not null;

-- 3. Idempotently upgrade primary key from `(room_id)` to `(room_id, user_id)`
do $$
declare
  v_pk_cols text[];
begin
  select array_agg(a.attname order by k.ord)
  into v_pk_cols
  from pg_constraint c
  join unnest(c.conkey) with ordinality as k(attnum, ord) on true
  join pg_attribute a
    on a.attrelid = c.conrelid
   and a.attnum = k.attnum
  where c.conrelid = 'public.match_god_eye_reports'::regclass
    and c.contype = 'p';

  if v_pk_cols is distinct from array['room_id', 'user_id']::text[] then
    alter table public.match_god_eye_reports
      drop constraint if exists match_god_eye_reports_pkey;
    alter table public.match_god_eye_reports
      add constraint match_god_eye_reports_pkey primary key (room_id, user_id);
  end if;
end $$;

-- 4. Supporting indexes for per-user lookup & monthly 1,200 TTS cap check
create index if not exists idx_match_god_eye_reports_user_updated
  on public.match_god_eye_reports (user_id, updated_at desc);

create index if not exists idx_match_god_eye_reports_audio_ready_updated
  on public.match_god_eye_reports (updated_at desc)
  where audio_status = 'ready';

-- Ensure Zero-Trust RLS remains strictly enabled (no client read/write policies)
alter table public.match_god_eye_reports enable row level security;

-- 5. Update `get_my_recent_matches` to join strictly on `(room_id, v_uid)`
create or replace function public.get_my_recent_matches(p_limit integer default 10)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_limit integer := least(10, greatest(1, coalesce(p_limit, 10)));
  v_result jsonb := '[]'::jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  with my_finished_rooms as (
    select
      r.id as room_id,
      case when r.is_ranked then 'ranked' else 'friendly' end as match_type,
      coalesce(r.lp_settled_at, r.updated_at, r.created_at) as finished_at,
      p.finish_rank as my_final_rank,
      case when r.is_ranked then p.lp_delta else null end as my_lp_delta
    from public.players p
    join public.rooms r on r.id = p.room_id
    where p.user_id = v_uid
      and p.is_bot = false
      and r.game_mode = 'online'
      and r.status = 'finished'
    order by coalesce(r.lp_settled_at, r.updated_at, r.created_at) desc, r.id desc
    limit v_limit
  ),
  enriched as (
    select
      m.room_id,
      m.match_type,
      m.finished_at,
      m.my_final_rank,
      (
        select count(*)::integer
        from public.players p_all
        where p_all.room_id = m.room_id
      ) as total_players,
      m.my_lp_delta,
      (
        select count(*)::integer
        from public.match_hand_logs l
        where l.room_id = m.room_id
          and l.is_bb_walk = false
      ) as valid_hand_count,
      exists (
        select 1
        from public.god_eye_unlocks u
        where u.room_id = m.room_id
          and u.user_id = v_uid
      ) as is_unlocked,
      rep.status as report_status
    from my_finished_rooms m
    left join public.match_god_eye_reports rep
      on rep.room_id = m.room_id
     and rep.user_id = v_uid
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'room_id', e.room_id,
        'match_type', e.match_type,
        'finished_at', e.finished_at,
        'my_final_rank', e.my_final_rank,
        'total_players', e.total_players,
        'my_lp_delta', e.my_lp_delta,
        'valid_hand_count', e.valid_hand_count,
        'is_unlocked', e.is_unlocked,
        'report_status', e.report_status,
        'can_open_god_eye', (
          (e.is_unlocked and e.report_status is not null)
          or e.valid_hand_count >= 3
        )
      )
      order by e.finished_at desc, e.room_id desc
    ),
    '[]'::jsonb
  )
  into v_result
  from enriched e;

  return v_result;
end;
$function$;

-- Strictly keep `anon` blocked from executing `get_my_recent_matches`
revoke all on function public.get_my_recent_matches(integer) from public, anon;
grant execute on function public.get_my_recent_matches(integer) to authenticated, service_role;
