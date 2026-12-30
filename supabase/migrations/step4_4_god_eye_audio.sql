-- ============================================================================
-- Phase 4 / Step 4-4: AI God's Eye Voice Narration (Chirp 3 HD Leda) Storage & Columns
--   - Creates private Supabase Storage bucket `god-eye-audio` (`public = false`)
--     with ZERO client RLS policies (strictly `service_role` upload & signed URLs).
--   - Adds `audio_status` and `audio_paths` columns to `public.match_god_eye_reports`.
--   - Preserves ALL existing Zero-Trust RLS policies on `match_hand_logs`,
--     `match_god_eye_reports`, `god_eye_unlocks`, and all 3 `pg_cron` jobs untouched.
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- 1. Create private Storage bucket `god-eye-audio` (NO client policies on storage.objects!)
insert into storage.buckets (id, name, public)
values ('god-eye-audio', 'god-eye-audio', false)
on conflict (id) do nothing;

-- 2. Extend `public.match_god_eye_reports` with cached audio metadata columns
alter table public.match_god_eye_reports
  add column if not exists audio_status text not null default 'pending'
    check (audio_status in ('pending', 'generating', 'ready', 'unavailable')),
  add column if not exists audio_paths jsonb null;
