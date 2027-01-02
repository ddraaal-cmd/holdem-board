import { type SupabaseClient, createClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders } from '../_shared/cors.ts';
import { buildRuleBasedFallbackAiJson } from './fallback.ts';
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_TIMEOUT_MS,
  GeminiCommentaryError,
  generateGeminiGodEyeCommentary,
} from './gemini.ts';
import { buildGodEyeFactsJson } from './scoring.ts';
import {
  TTS_BUCKET_NAME,
  synthesizeAndCacheReportAudio,
} from './tts.ts';
import type {
  ConsumeGodEyeAccessResult,
  GodEyeAudioStatus,
  GodEyeFallbackReason,
  GodEyeFactsJson,
  MatchGodEyeReportRow,
  MatchHandLogDbRow,
  RoomPlayerStandingInput,
} from './types.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZOMBIE_LOCK_MS = 35_000;
const AUDIO_ZOMBIE_LOCK_MS = 45_000;
const AUDIO_SIGNED_URL_EXPIRES_SEC = 3600;
const MAX_FREE_RETRIES = 3;
const REPORT_BASE_SELECT_COLUMNS =
  'room_id, user_id, status, facts_json, ai_json, model_used, retry_count, started_at, completed_at, updated_at';
const REPORT_SELECT_COLUMNS = `${REPORT_BASE_SELECT_COLUMNS}, audio_status, audio_paths`;

type AnalyzeMode = 'open' | 'poll' | 'retry';

interface HydratedReportRow extends MatchGodEyeReportRow {
  /** Internal runtime flag set when Step 4-4 SQL columns (`audio_status`/`audio_paths`) are not yet migrated. */
  _audioSchemaMissing?: boolean;
}

function hasGoogleTtsApiKey(): boolean {
  return Boolean((Deno.env.get('GOOGLE_TTS_API_KEY') ?? '').trim());
}

/**
 * Detects Postgres `42703` (undefined_column) / PostgREST `PGRST204` schema-cache errors
 * for Step 4-4 `audio_status` / `audio_paths` columns so text reports NEVER crash with 500
 * even before `supabase/migrations/step4_4_god_eye_audio.sql` is applied.
 */
function isMissingAudioColumnError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; details?: unknown; hint?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const combined = `${String(e.message ?? '')} ${String(e.details ?? '')} ${String(e.hint ?? '')}`.toLowerCase();
  if (code === '42703' || code === 'PGRST204') {
    return combined.includes('audio_status') || combined.includes('audio_paths');
  }
  return (
    (combined.includes('audio_status') || combined.includes('audio_paths')) &&
    (combined.includes('does not exist') || combined.includes('schema cache'))
  );
}

function normalizeAudioPaths(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    ([k, v]) => typeof k === 'string' && k.length > 0 && typeof v === 'string' && v.length > 0,
  ) as Array<[string, string]>;
  if (entries.length === 0) return null;
  return Object.fromEntries(entries);
}

function normalizeReportRow(
  raw: Record<string, unknown> | null | undefined,
  audioSchemaMissing = false,
): HydratedReportRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as unknown as MatchGodEyeReportRow;
  const rawAudioStatus = r.audio_status;
  const validAudioStatus: GodEyeAudioStatus =
    audioSchemaMissing
      ? 'unavailable'
      : rawAudioStatus === 'pending' ||
          rawAudioStatus === 'generating' ||
          rawAudioStatus === 'ready' ||
          rawAudioStatus === 'unavailable'
        ? rawAudioStatus
        : 'pending';

  return {
    ...r,
    audio_status: validAudioStatus,
    audio_paths: audioSchemaMissing ? null : normalizeAudioPaths(r.audio_paths),
    _audioSchemaMissing: audioSchemaMissing,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
    },
  });
}

function mapConsumeErrorStatus(errorCode?: string): number {
  switch (errorCode) {
    case 'ROOM_NOT_FOUND':
    case 'PROFILE_NOT_FOUND':
      return 404;
    case 'NOT_PARTICIPANT':
      return 403;
    case 'QUOTA_EXHAUSTED':
      return 402;
    case 'INVALID_ARGUMENTS':
      return 400;
    default:
      return 409;
  }
}

function isZombieLockExpired(startedAt: string | null): boolean {
  if (!startedAt) return true;
  const parsedMs = Date.parse(startedAt);
  if (!Number.isFinite(parsedMs)) return true;
  return Date.now() - parsedMs >= ZOMBIE_LOCK_MS;
}

/**
 * Schedules background Gemini execution via `EdgeRuntime.waitUntil` in Supabase Edge Runtime,
 * with a safe fire-and-forget fallback for local runtimes lacking `EdgeRuntime`.
 */
function scheduleBackground(task: Promise<unknown>): void {
  const edgeRuntime = (
    globalThis as unknown as {
      EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void };
    }
  ).EdgeRuntime;

  if (edgeRuntime && typeof edgeRuntime.waitUntil === 'function') {
    edgeRuntime.waitUntil(task);
  } else {
    task.catch((err) => {
      console.error('[analyze-god-eye] BACKGROUND_TASK_UNHANDLED:', err);
    });
  }
}

/**
 * Executes Gemini HIGH-thinking commentary in the background and persists either
 * `ready` (AI output) or `fallback` (deterministic rule-based commentary) FIRST
 * so text delivery has zero latency, then immediately synthesizes & caches Chirp 3 HD
 * Leda MP3 voice narrations in the same background task.
 * Guarantees the report row NEVER remains stuck in `generating` on any error.
 */
async function runAiCommentary(
  adminClient: SupabaseClient,
  roomId: string,
  userId: string,
  factsJson: GodEyeFactsJson,
  expectedStartedAt: string | null,
): Promise<void> {
  const apiKey = Deno.env.get('GEMINI_API_KEY') ?? '';
  const model = Deno.env.get('GEMINI_MODEL')?.trim() || DEFAULT_GEMINI_MODEL;
  const ttsEnabled = hasGoogleTtsApiKey();
  const initialAudioStatus: GodEyeAudioStatus = ttsEnabled ? 'generating' : 'unavailable';

  try {
    const { aiJson, modelUsed } = await generateGeminiGodEyeCommentary(factsJson, {
      apiKey,
      model,
      timeoutMs: GEMINI_TIMEOUT_MS,
    });

    const nowIso = new Date().toISOString();
    let audioSchemaMissing = false;

    const persistReady = async (includeAudioCols: boolean) => {
      const payload: Record<string, unknown> = {
        status: 'ready',
        ai_json: aiJson,
        model_used: modelUsed,
        completed_at: nowIso,
        updated_at: nowIso,
      };
      if (includeAudioCols) {
        payload.audio_status = initialAudioStatus;
        payload.audio_paths = null;
      }
      let q = adminClient
        .from('match_god_eye_reports')
        .update(payload)
        .eq('room_id', roomId)
        .eq('user_id', userId)
        .eq('status', 'generating');
      if (expectedStartedAt) {
        q = q.eq('started_at', expectedStartedAt);
      }
      return await q.select('room_id').maybeSingle();
    };

    let { data: savedRow, error: readyErr } = await persistReady(true);
    if (readyErr && isMissingAudioColumnError(readyErr)) {
      audioSchemaMissing = true;
      console.warn(
        '[analyze-god-eye] AUDIO_COLUMNS_MISSING_MIGRATION_NEEDED (save ready): Run supabase/migrations/step4_4_god_eye_audio.sql',
      );
      const retryRes = await persistReady(false);
      savedRow = retryRes.data;
      readyErr = retryRes.error;
    }

    if (readyErr) {
      console.error('[analyze-god-eye] SAVE_READY_ERROR:', {
        roomId,
        userId,
        code: readyErr.code,
        message: readyErr.message,
      });
      return;
    }

    if (savedRow && ttsEnabled && !audioSchemaMissing) {
      try {
        await synthesizeAndCacheReportAudio(adminClient, roomId, aiJson, {
          requesterUserId: userId,
          requireGeneratingStatus: true,
        });
      } catch (ttsErr) {
        console.error('[analyze-god-eye] READY_TTS_ISOLATED_ERROR:', { roomId, userId, ttsErr });
      }
    }
  } catch (err) {
    let fallbackReason: GodEyeFallbackReason = 'UNAVAILABLE';
    if (err instanceof GeminiCommentaryError) {
      fallbackReason = err.fallbackReason;
    } else if (err instanceof Error && err.name === 'AbortError') {
      fallbackReason = 'TIMEOUT';
    }

    console.error('[analyze-god-eye] GEMINI_FAILED_FALLBACK:', {
      roomId,
      userId,
      model,
      fallbackReason,
      message: err instanceof Error ? err.message : String(err),
    });

    try {
      const fallbackJson = buildRuleBasedFallbackAiJson(factsJson, fallbackReason);
      const nowIso = new Date().toISOString();
      let audioSchemaMissing = false;

      const persistFallback = async (includeAudioCols: boolean) => {
        const payload: Record<string, unknown> = {
          status: 'fallback',
          ai_json: fallbackJson,
          model_used: 'rule-based-fallback',
          updated_at: nowIso,
        };
        if (includeAudioCols) {
          payload.audio_status = initialAudioStatus;
          payload.audio_paths = null;
        }
        let q = adminClient
          .from('match_god_eye_reports')
          .update(payload)
          .eq('room_id', roomId)
          .eq('user_id', userId)
          .eq('status', 'generating');
        if (expectedStartedAt) {
          q = q.eq('started_at', expectedStartedAt);
        }
        return await q.select('room_id').maybeSingle();
      };

      let { data: savedFallbackRow, error: fbErr } = await persistFallback(true);
      if (fbErr && isMissingAudioColumnError(fbErr)) {
        audioSchemaMissing = true;
        console.warn(
          '[analyze-god-eye] AUDIO_COLUMNS_MISSING_MIGRATION_NEEDED (save fallback): Run supabase/migrations/step4_4_god_eye_audio.sql',
        );
        const retryRes = await persistFallback(false);
        savedFallbackRow = retryRes.data;
        fbErr = retryRes.error;
      }

      if (fbErr) {
        console.error('[analyze-god-eye] SAVE_FALLBACK_ERROR:', {
          roomId,
          userId,
          code: fbErr.code,
          message: fbErr.message,
        });
        return;
      }

      if (savedFallbackRow && ttsEnabled && !audioSchemaMissing) {
        try {
          await synthesizeAndCacheReportAudio(adminClient, roomId, fallbackJson, {
            requesterUserId: userId,
            requireGeneratingStatus: true,
          });
        } catch (ttsErr) {
          console.error('[analyze-god-eye] FALLBACK_TTS_ISOLATED_ERROR:', { roomId, userId, ttsErr });
        }
      }
    } catch (innerErr) {
      console.error('[analyze-god-eye] FALLBACK_UNEXPECTED_ERROR:', {
        roomId,
        userId,
        err: innerErr,
      });
    }
  }
}

/**
 * Atomically recovers a `generating` report whose `started_at` is older than 45 seconds.
 * Returns the updated row ONLY if this request won the recovery lock.
 */
async function tryRecoverZombieLock(
  adminClient: SupabaseClient,
  roomId: string,
  userId: string,
  currentStartedAt: string | null,
): Promise<HydratedReportRow | null> {
  if (!isZombieLockExpired(currentStartedAt)) return null;

  const nowIso = new Date().toISOString();
  const zombieCutoffIso = new Date(Date.now() - ZOMBIE_LOCK_MS).toISOString();

  const runUpdate = async (selectCols: string) => {
    const query = adminClient
      .from('match_god_eye_reports')
      .update({
        started_at: nowIso,
        updated_at: nowIso,
      })
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .eq('status', 'generating');

    const guarded = currentStartedAt
      ? query.lt('started_at', zombieCutoffIso)
      : query.is('started_at', null);

    return await guarded.select(selectCols).maybeSingle();
  };

  let { data, error } = await runUpdate(REPORT_SELECT_COLUMNS);
  if (error && isMissingAudioColumnError(error)) {
    console.warn(
      '[analyze-god-eye] AUDIO_COLUMNS_MISSING_MIGRATION_NEEDED (zombie recovery): Run supabase/migrations/step4_4_god_eye_audio.sql',
    );
    const fallbackRes = await runUpdate(REPORT_BASE_SELECT_COLUMNS);
    if (fallbackRes.error) {
      console.error('[analyze-god-eye] ZOMBIE_RECOVERY_ERROR:', {
        roomId,
        userId,
        code: fallbackRes.error.code,
        message: fallbackRes.error.message,
      });
      return null;
    }
    return normalizeReportRow(fallbackRes.data as Record<string, unknown> | null, true);
  }

  if (error) {
    console.error('[analyze-god-eye] ZOMBIE_RECOVERY_ERROR:', {
      roomId,
      userId,
      code: error.code,
      message: error.message,
    });
    return null;
  }

  return normalizeReportRow(data as Record<string, unknown> | null, false);
}

async function fetchReportRow(
  adminClient: SupabaseClient,
  roomId: string,
  userId: string,
): Promise<HydratedReportRow | null> {
  const { data, error } = await adminClient
    .from('match_god_eye_reports')
    .select(REPORT_SELECT_COLUMNS)
    .eq('room_id', roomId)
    .eq('user_id', userId)
    .limit(1)
    .maybeSingle();

  if (error && isMissingAudioColumnError(error)) {
    console.warn(
      '[analyze-god-eye] AUDIO_COLUMNS_MISSING_MIGRATION_NEEDED (fetchReportRow): Run supabase/migrations/step4_4_god_eye_audio.sql to enable Leda voice narration.',
    );
    const { data: baseData, error: baseError } = await adminClient
      .from('match_god_eye_reports')
      .select(REPORT_BASE_SELECT_COLUMNS)
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .limit(1)
      .maybeSingle();

    if (baseError) {
      throw baseError;
    }
    return normalizeReportRow(baseData as Record<string, unknown> | null, true);
  }

  if (error) {
    throw error;
  }
  return normalizeReportRow(data as Record<string, unknown> | null, false);
}

/**
 * Quietly backfills Leda TTS audio for legacy `ready`/`fallback` reports whose
 * `audio_status` is still `'pending'`, and also releases stale audio locks (> 45s).
 * STRICT ISOLATION: Any audio/DB/storage error degrades gracefully to
 * `audio_status = 'unavailable'` and NEVER fails the text report request.
 */
async function maybeBackfillLegacyAudio(
  adminClient: SupabaseClient,
  report: HydratedReportRow,
  userId: string,
): Promise<HydratedReportRow> {
  if (report._audioSchemaMissing) {
    return { ...report, audio_status: 'unavailable', audio_paths: null };
  }

  if (report.status === 'generating' || !report.ai_json) {
    return report;
  }

  try {
    const curAudioStatus: GodEyeAudioStatus = report.audio_status ?? 'pending';

    // Safety guard: release crashed audio_status='generating' older than 45s
    if (curAudioStatus === 'generating' && report.updated_at) {
      const updatedMs = Date.parse(report.updated_at);
      if (Number.isFinite(updatedMs) && Date.now() - updatedMs >= AUDIO_ZOMBIE_LOCK_MS) {
        const nowIso = new Date().toISOString();
        const { data: unstuck } = await adminClient
          .from('match_god_eye_reports')
          .update({ audio_status: 'unavailable', updated_at: nowIso })
          .eq('room_id', report.room_id)
          .eq('user_id', userId)
          .eq('audio_status', 'generating')
          .select(REPORT_SELECT_COLUMNS)
          .maybeSingle();
        return (
          normalizeReportRow(unstuck as Record<string, unknown> | null, false) ?? {
            ...report,
            audio_status: 'unavailable',
          }
        );
      }
      return report;
    }

    if (curAudioStatus !== 'pending') {
      return report;
    }

    const nowIso = new Date().toISOString();
    if (!hasGoogleTtsApiKey()) {
      const { data: markedUnavailable } = await adminClient
        .from('match_god_eye_reports')
        .update({ audio_status: 'unavailable', updated_at: nowIso })
        .eq('room_id', report.room_id)
        .eq('user_id', userId)
        .eq('audio_status', 'pending')
        .select(REPORT_SELECT_COLUMNS)
        .maybeSingle();
      return (
        normalizeReportRow(markedUnavailable as Record<string, unknown> | null, false) ?? {
          ...report,
          audio_status: 'unavailable',
        }
      );
    }

    // Atomic CAS claim (`pending` -> `generating`) so concurrent viewers never duplicate TTS calls
    const { data: claimed, error: claimErr } = await adminClient
      .from('match_god_eye_reports')
      .update({ audio_status: 'generating', updated_at: nowIso })
      .eq('room_id', report.room_id)
      .eq('user_id', userId)
      .eq('audio_status', 'pending')
      .select(REPORT_SELECT_COLUMNS)
      .maybeSingle();

    if (claimErr) {
      console.error('[analyze-god-eye] AUDIO_BACKFILL_CLAIM_ERROR:', {
        roomId: report.room_id,
        userId,
        code: claimErr.code,
        message: claimErr.message,
      });
      return { ...report, audio_status: 'unavailable' };
    }

    if (claimed) {
      const updatedRow = normalizeReportRow(claimed as Record<string, unknown>, false) ?? {
        ...report,
        audio_status: 'generating' as GodEyeAudioStatus,
      };
      if (updatedRow.ai_json) {
        scheduleBackground(
          synthesizeAndCacheReportAudio(adminClient, updatedRow.room_id, updatedRow.ai_json, {
            requesterUserId: userId,
            requireGeneratingStatus: true,
          }),
        );
      }
      return updatedRow;
    }

    const latest = await fetchReportRow(adminClient, report.room_id, userId);
    return latest ?? { ...report, audio_status: 'unavailable' };
  } catch (err) {
    console.error('[analyze-god-eye] AUDIO_BACKFILL_ISOLATED_ERROR:', {
      roomId: report.room_id,
      userId,
      message: err instanceof Error ? err.message : String(err),
    });
    return { ...report, audio_status: 'unavailable', audio_paths: null };
  }
}

/**
 * Generates 1-hour signed download URLs in parallel for every cached highlight MP3
 * inside the strictly private `god-eye-audio` bucket.
 * STRICT ISOLATION: Never throws even if bucket is missing or Storage errors occur.
 */
async function signAudioUrls(
  adminClient: SupabaseClient,
  audioPaths: Record<string, string> | null | undefined,
): Promise<Record<string, string>> {
  try {
    const normalized = normalizeAudioPaths(audioPaths);
    if (!normalized) return {};

    const entries = Object.entries(normalized);
    if (entries.length === 0) return {};

    const settled = await Promise.allSettled(
      entries.map(async ([highlightId, objectPath]) => {
        const { data, error } = await adminClient.storage
          .from(TTS_BUCKET_NAME)
          .createSignedUrl(objectPath, AUDIO_SIGNED_URL_EXPIRES_SEC);

        if (error || !data?.signedUrl) {
          console.error('[analyze-god-eye] CREATE_SIGNED_URL_FAILED:', {
            highlightId,
            objectPath,
            message: error?.message,
          });
          return null;
        }
        return [highlightId, data.signedUrl] as const;
      }),
    );

    const signed: Record<string, string> = {};
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) {
        signed[item.value[0]] = item.value[1];
      }
    }
    return signed;
  } catch (err) {
    console.error('[analyze-god-eye] SIGN_AUDIO_URLS_ISOLATED_ERROR:', {
      message: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

async function hasUserUnlockedReport(
  adminClient: SupabaseClient,
  roomId: string,
  userId: string,
): Promise<boolean> {
  const { data, error } = await adminClient
    .from('god_eye_unlocks')
    .select('id')
    .eq('room_id', roomId)
    .eq('user_id', userId)
    .limit(1)
    .maybeSingle();

  if (error) {
    throw error;
  }
  return Boolean(data?.id);
}

async function refundIfCharged(
  adminClient: SupabaseClient,
  roomId: string,
  userId: string,
  access: ConsumeGodEyeAccessResult,
): Promise<boolean> {
  if (!access.charged) return false;
  const { error } = await adminClient.rpc('refund_god_eye_access', {
    p_room_id: roomId,
    p_user_id: userId,
  });
  if (error) {
    console.error('[analyze-god-eye] REFUND_FAILED:', {
      roomId,
      userId,
      code: error.code,
      message: error.message,
    });
    return false;
  }
  return true;
}

/**
 * Non-fatal legacy replay hydration:
 * For older cached reports whose `facts_json.match_summary.players` lack `chip_delta`
 * (friendly matches) or `user_id`, enriches those fields on-the-fly from `players`
 * and `match_hand_logs` if still retained (zero DB migration, never fails the request).
 */
async function hydrateLegacySummaryPlayers(
  adminClient: SupabaseClient,
  factsJson: GodEyeFactsJson,
): Promise<GodEyeFactsJson> {
  const players = factsJson?.match_summary?.players;
  const roomId = factsJson?.match_summary?.room_id;
  if (!roomId || !Array.isArray(players) || players.length === 0) {
    return factsJson;
  }

  const needsChipDelta =
    factsJson.match_summary.match_type === 'friendly' &&
    players.some((p) => typeof p.chip_delta !== 'number');
  const needsUserId = players.some((p) => !p.is_bot && !p.user_id);

  if (!needsChipDelta && !needsUserId) {
    return factsJson;
  }

  try {
    const [playersRes, firstLogRes, lastLogRes] = await Promise.all([
      adminClient
        .from('players')
        .select('user_id, seat_index, is_bot, chips, lp_delta')
        .eq('room_id', roomId),
      needsChipDelta
        ? adminClient
            .from('match_hand_logs')
            .select('hand_no, players_snapshot')
            .eq('room_id', roomId)
            .order('hand_no', { ascending: true })
            .limit(1)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      needsChipDelta
        ? adminClient
            .from('match_hand_logs')
            .select('hand_no, players_snapshot')
            .eq('room_id', roomId)
            .order('hand_no', { ascending: false })
            .limit(1)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);

    const playerRowBySeat = new Map<
      number,
      { user_id: string | null; is_bot: boolean; chips: number | null; lp_delta: number | null }
    >();
    if (!playersRes.error && Array.isArray(playersRes.data)) {
      for (const row of playersRes.data as Array<{
        user_id: string | null;
        seat_index: number;
        is_bot: boolean;
        chips: number | null;
        lp_delta: number | null;
      }>) {
        if (typeof row.seat_index === 'number') {
          playerRowBySeat.set(row.seat_index, row);
        }
      }
    }

    const firstStartingBySeat = new Map<number, number>();
    const firstSnap = (firstLogRes.data as { players_snapshot?: Array<{ seat?: number; starting_chips?: number }> } | null)
      ?.players_snapshot;
    if (Array.isArray(firstSnap)) {
      for (const sp of firstSnap) {
        if (
          typeof sp.seat === 'number' &&
          typeof sp.starting_chips === 'number' &&
          Number.isFinite(sp.starting_chips)
        ) {
          firstStartingBySeat.set(sp.seat, Math.round(sp.starting_chips));
        }
      }
    }

    const lastEndingBySeat = new Map<number, number>();
    const lastSnap = (lastLogRes.data as { players_snapshot?: Array<{ seat?: number; ending_chips?: number }> } | null)
      ?.players_snapshot;
    if (Array.isArray(lastSnap)) {
      for (const sp of lastSnap) {
        if (
          typeof sp.seat === 'number' &&
          typeof sp.ending_chips === 'number' &&
          Number.isFinite(sp.ending_chips)
        ) {
          lastEndingBySeat.set(sp.seat, Math.round(sp.ending_chips));
        }
      }
    }

    const hydratedPlayers = players.map((p) => {
      const dbRow = playerRowBySeat.get(p.seat);
      const userId = p.is_bot ? null : (p.user_id ?? dbRow?.user_id ?? null);
      const startingChips =
        typeof p.starting_chips === 'number' && Number.isFinite(p.starting_chips)
          ? Math.round(p.starting_chips)
          : (firstStartingBySeat.get(p.seat) ?? null);
      const finalChips =
        typeof p.final_chips === 'number' && Number.isFinite(p.final_chips)
          ? Math.round(p.final_chips)
          : typeof dbRow?.chips === 'number' && Number.isFinite(dbRow.chips)
            ? Math.round(dbRow.chips)
            : (lastEndingBySeat.get(p.seat) ?? null);
      const chipDelta =
        typeof p.chip_delta === 'number' && Number.isFinite(p.chip_delta)
          ? Math.round(p.chip_delta)
          : startingChips !== null && finalChips !== null
            ? finalChips - startingChips
            : null;

      return {
        ...p,
        user_id: userId,
        starting_chips: startingChips,
        final_chips: finalChips,
        chip_delta: chipDelta,
      };
    });

    return {
      ...factsJson,
      match_summary: {
        ...factsJson.match_summary,
        players: hydratedPlayers,
      },
    };
  } catch {
    return factsJson;
  }
}

async function formatReportPayload(
  adminClient: SupabaseClient,
  report: HydratedReportRow,
  access?: ConsumeGodEyeAccessResult,
): Promise<Record<string, unknown>> {
  const retryCount = Math.max(0, Number(report.retry_count) || 0);
  let audioStatus: GodEyeAudioStatus = report._audioSchemaMissing
    ? 'unavailable'
    : (report.audio_status ?? 'unavailable');
  let audioUrls: Record<string, string> = {};

  if (!report._audioSchemaMissing && report.status !== 'generating') {
    const safePaths = normalizeAudioPaths(report.audio_paths);
    if (safePaths) {
      audioUrls = await signAudioUrls(adminClient, safePaths);
      if (audioStatus === 'ready' && Object.keys(audioUrls).length === 0) {
        // Bucket missing or files removed -> gracefully degrade without breaking text report
        audioStatus = 'unavailable';
      }
    } else if (audioStatus === 'ready') {
      audioStatus = 'unavailable';
    }
  }

  const hydratedFacts = await hydrateLegacySummaryPlayers(adminClient, report.facts_json);

  const base: Record<string, unknown> = {
    ok: true,
    status: report.status,
    facts_json: hydratedFacts,
    ai_json: report.status === 'generating' ? null : report.ai_json,
    retry_count: retryCount,
    can_retry: report.status === 'fallback' && retryCount < MAX_FREE_RETRIES,
    model_used: report.model_used,
    audio_status: audioStatus,
    audio_urls: audioUrls,
  };
  if (access) {
    base.access = access;
  }
  return base;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      return jsonResponse({ ok: false, error: 'SERVER_CONFIG_ERROR' }, 500);
    }

    // ------------------------------------------------------------------------
    // Step 1 Auth: Strictly verify caller JWT identity (`401` on failure)
    // ------------------------------------------------------------------------
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
    }

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser();

    if (authError || !user) {
      return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
    }

    // ------------------------------------------------------------------------
    // Parse request payload: `{ room_id: string, mode?: 'open' | 'poll' | 'retry' }`
    // ------------------------------------------------------------------------
    let roomId = '';
    let mode: AnalyzeMode = 'open';
    try {
      const body = (await req.json()) as { room_id?: unknown; mode?: unknown };
      if (typeof body?.room_id === 'string') {
        roomId = body.room_id.trim();
      }
      if (body?.mode !== undefined) {
        if (body.mode === 'open' || body.mode === 'poll' || body.mode === 'retry') {
          mode = body.mode;
        } else {
          return jsonResponse({ ok: false, error: 'INVALID_MODE' }, 400);
        }
      }
    } catch {
      return jsonResponse({ ok: false, error: 'INVALID_JSON_BODY' }, 400);
    }

    if (!UUID_REGEX.test(roomId)) {
      return jsonResponse({ ok: false, error: 'INVALID_ROOM_ID' }, 400);
    }

    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // ========================================================================
    // MODE B: `poll` (Zero-Trust unlock check -> per-user status poll + 45s zombie recovery)
    // ========================================================================
    if (mode === 'poll') {
      const unlocked = await hasUserUnlockedReport(adminClient, roomId, user.id);
      if (!unlocked) {
        return jsonResponse({ ok: false, error: 'FORBIDDEN' }, 403);
      }

      const report = await fetchReportRow(adminClient, roomId, user.id);
      if (!report) {
        return jsonResponse({ ok: false, error: 'REPORT_NOT_FOUND' }, 404);
      }

      if (report.status === 'generating' && isZombieLockExpired(report.started_at)) {
        const recovered = await tryRecoverZombieLock(
          adminClient,
          roomId,
          user.id,
          report.started_at,
        );
        if (recovered) {
          scheduleBackground(
            runAiCommentary(adminClient, roomId, user.id, recovered.facts_json, recovered.started_at),
          );
          return jsonResponse(await formatReportPayload(adminClient, recovered), 200);
        }
      }

      const hydratedReport = await maybeBackfillLegacyAudio(adminClient, report, user.id);
      return jsonResponse(await formatReportPayload(adminClient, hydratedReport), 200);
    }

    // ========================================================================
    // MODE C: `retry` (100% FREE retry after HTTP 429/failure; NEVER calls consume)
    // ========================================================================
    if (mode === 'retry') {
      const unlocked = await hasUserUnlockedReport(adminClient, roomId, user.id);
      if (!unlocked) {
        return jsonResponse({ ok: false, error: 'FORBIDDEN' }, 403);
      }

      const report = await fetchReportRow(adminClient, roomId, user.id);
      if (!report) {
        return jsonResponse({ ok: false, error: 'REPORT_NOT_FOUND' }, 404);
      }

      if (report.status === 'ready') {
        const hydrated = await maybeBackfillLegacyAudio(adminClient, report, user.id);
        return jsonResponse(await formatReportPayload(adminClient, hydrated), 200);
      }

      const curRetryCount = Math.max(0, Number(report.retry_count) || 0);
      if (curRetryCount >= MAX_FREE_RETRIES) {
        return jsonResponse(
          {
            ok: false,
            error: 'RETRY_LIMIT_REACHED',
            retry_count: curRetryCount,
            can_retry: false,
          },
          409,
        );
      }

      const canRetryGenerating =
        report.status === 'generating' && isZombieLockExpired(report.started_at);

      if (report.status === 'fallback' || canRetryGenerating) {
        const nowIso = new Date().toISOString();
        const zombieCutoffIso = new Date(Date.now() - ZOMBIE_LOCK_MS).toISOString();

        const runRetryLock = async (includeAudioCols: boolean) => {
          const payload: Record<string, unknown> = {
            status: 'generating',
            retry_count: curRetryCount + 1,
            started_at: nowIso,
            updated_at: nowIso,
          };
          if (includeAudioCols) {
            payload.audio_status = 'pending';
            payload.audio_paths = null;
          }
          let q = adminClient
            .from('match_god_eye_reports')
            .update(payload)
            .eq('room_id', roomId)
            .eq('user_id', user.id)
            .eq('status', report.status)
            .eq('retry_count', curRetryCount)
            .lt('retry_count', MAX_FREE_RETRIES);

          if (report.status === 'generating') {
            q = report.started_at
              ? q.lt('started_at', zombieCutoffIso)
              : q.is('started_at', null);
          }

          return await q
            .select(includeAudioCols ? REPORT_SELECT_COLUMNS : REPORT_BASE_SELECT_COLUMNS)
            .maybeSingle();
        };

        let retrySchemaMissing = Boolean(report._audioSchemaMissing);
        let { data: lockedRow, error: lockErr } = await runRetryLock(!retrySchemaMissing);
        if (lockErr && !retrySchemaMissing && isMissingAudioColumnError(lockErr)) {
          retrySchemaMissing = true;
          console.warn(
            '[analyze-god-eye] AUDIO_COLUMNS_MISSING_MIGRATION_NEEDED (retry lock): Run supabase/migrations/step4_4_god_eye_audio.sql',
          );
          const fbRes = await runRetryLock(false);
          lockedRow = fbRes.data;
          lockErr = fbRes.error;
        }

        if (lockErr) {
          console.error('[analyze-god-eye] RETRY_LOCK_ERROR:', {
            roomId,
            userId: user.id,
            code: lockErr.code,
            message: lockErr.message,
          });
          return jsonResponse({ ok: false, error: 'RETRY_LOCK_FAILED' }, 500);
        }

        if (lockedRow) {
          const updated = normalizeReportRow(
            lockedRow as Record<string, unknown>,
            retrySchemaMissing,
          )!;
          scheduleBackground(
            runAiCommentary(adminClient, roomId, user.id, updated.facts_json, updated.started_at),
          );
          return jsonResponse(await formatReportPayload(adminClient, updated), 200);
        }

        // Another concurrent request won the CAS lock -> re-read & return without duplicate Gemini call
        const latest = await fetchReportRow(adminClient, roomId, user.id);
        if (latest) {
          return jsonResponse(await formatReportPayload(adminClient, latest), 200);
        }
      }

      // Still freshly generating (< 45s)
      return jsonResponse(await formatReportPayload(adminClient, report), 200);
    }

    // ========================================================================
    // MODE A: `open` (Atomic quota/unlock -> per-user cached OR 0.3s facts + bg AI)
    // ========================================================================
    const { data: accessData, error: accessErr } = await adminClient.rpc(
      'consume_god_eye_access',
      {
        p_room_id: roomId,
        p_user_id: user.id,
      },
    );

    if (accessErr || !accessData) {
      console.error('[analyze-god-eye] CONSUME_ACCESS_RPC_FAILED:', {
        roomId,
        userId: user.id,
        code: accessErr?.code,
        message: accessErr?.message,
      });
      return jsonResponse({ ok: false, error: 'ACCESS_CHECK_FAILED' }, 500);
    }

    const access = accessData as ConsumeGodEyeAccessResult;
    if (!access.ok) {
      return jsonResponse(access, mapConsumeErrorStatus(access.error));
    }

    // Check per-requester `(room_id, user_id)` report cache first (zero duplicate billing!)
    const existingReport = await fetchReportRow(adminClient, roomId, user.id);
    if (existingReport) {
      if (existingReport.status === 'ready') {
        const hydrated = await maybeBackfillLegacyAudio(adminClient, existingReport, user.id);
        return jsonResponse(await formatReportPayload(adminClient, hydrated, access), 200);
      }

      if (existingReport.status === 'generating') {
        if (isZombieLockExpired(existingReport.started_at)) {
          const recovered = await tryRecoverZombieLock(
            adminClient,
            roomId,
            user.id,
            existingReport.started_at,
          );
          if (recovered) {
            scheduleBackground(
              runAiCommentary(adminClient, roomId, user.id, recovered.facts_json, recovered.started_at),
            );
            return jsonResponse(await formatReportPayload(adminClient, recovered, access), 200);
          }
        }
        return jsonResponse(await formatReportPayload(adminClient, existingReport, access), 200);
      }

      // `status === 'fallback'`
      const hydratedFallback = await maybeBackfillLegacyAudio(adminClient, existingReport, user.id);
      return jsonResponse(await formatReportPayload(adminClient, hydratedFallback, access), 200);
    }

    // First-ever personalized generation for `(room_id, user_id)`: build deterministic `facts_json` (< 0.3s)
    let factsJson: GodEyeFactsJson;
    try {
      const [roomRes, playersRes, handLogsRes] = await Promise.all([
        adminClient
          .from('rooms')
          .select('id, is_ranked, game_mode, status')
          .eq('id', roomId)
          .limit(1)
          .maybeSingle(),
        adminClient
          .from('players')
          .select('user_id, seat_index, nickname, is_bot, chips, finish_rank, lp_delta')
          .eq('room_id', roomId)
          .order('seat_index', { ascending: true }),
        adminClient
          .from('match_hand_logs')
          .select(
            'id, room_id, hand_no, is_bb_walk, is_showdown, has_human_participation, pot_size, small_blind, big_blind, board_cards, winners, ice_heart_snipe_seats, players_snapshot, actions_timeline',
          )
          .eq('room_id', roomId)
          .order('hand_no', { ascending: true }),
      ]);

      if (roomRes.error || !roomRes.data) {
        throw new Error('ROOM_FETCH_FAILED');
      }
      if (playersRes.error || !Array.isArray(playersRes.data)) {
        throw new Error('PLAYERS_FETCH_FAILED');
      }
      if (handLogsRes.error || !Array.isArray(handLogsRes.data)) {
        throw new Error('HAND_LOGS_FETCH_FAILED');
      }

      const standingPlayers = playersRes.data as RoomPlayerStandingInput[];
      const requesterPlayer =
        standingPlayers.find((p) => !p.is_bot && p.user_id === user.id) ?? null;

      factsJson = buildGodEyeFactsJson({
        roomId,
        matchType: roomRes.data.is_ranked ? 'ranked' : 'friendly',
        handLogs: handLogsRes.data as MatchHandLogDbRow[],
        players: standingPlayers,
        requesterUserId: user.id,
        requesterSeat: requesterPlayer?.seat_index ?? null,
        requesterNickname: requesterPlayer?.nickname ?? null,
      });
    } catch (factsErr) {
      const errCode =
        factsErr instanceof Error && factsErr.message === 'INSUFFICIENT_HANDS'
          ? 'INSUFFICIENT_HANDS'
          : 'FACTS_GENERATION_FAILED';
      console.error('[analyze-god-eye] FACTS_GENERATION_ERROR:', {
        roomId,
        userId: user.id,
        errCode,
        err: factsErr,
      });
      const refunded = await refundIfCharged(adminClient, roomId, user.id, access);
      return jsonResponse(
        { ok: false, error: errCode, refunded },
        errCode === 'INSUFFICIENT_HANDS' ? 409 : 500,
      );
    }

    // Atomic per-user lock via `ON CONFLICT (room_id, user_id) DO NOTHING` (`ignoreDuplicates: true`)
    const nowIso = new Date().toISOString();
    const runInitialUpsert = async (includeAudioCols: boolean) => {
      const payload: Record<string, unknown> = {
        room_id: roomId,
        user_id: user.id,
        status: 'generating',
        facts_json: factsJson,
        ai_json: null,
        model_used: null,
        retry_count: 0,
        started_at: nowIso,
        completed_at: null,
        updated_at: nowIso,
      };
      if (includeAudioCols) {
        payload.audio_status = 'pending';
        payload.audio_paths = null;
      }
      return await adminClient
        .from('match_god_eye_reports')
        .upsert(payload, {
          onConflict: 'room_id,user_id',
          ignoreDuplicates: true,
        })
        .select(includeAudioCols ? REPORT_SELECT_COLUMNS : REPORT_BASE_SELECT_COLUMNS);
    };

    let insertSchemaMissing = false;
    let { data: insertedRows, error: insertErr } = await runInitialUpsert(true);
    if (insertErr && isMissingAudioColumnError(insertErr)) {
      insertSchemaMissing = true;
      console.warn(
        '[analyze-god-eye] AUDIO_COLUMNS_MISSING_MIGRATION_NEEDED (initial upsert): Run supabase/migrations/step4_4_god_eye_audio.sql',
      );
      const fbRes = await runInitialUpsert(false);
      insertedRows = fbRes.data;
      insertErr = fbRes.error;
    }

    if (insertErr) {
      console.error('[analyze-god-eye] REPORT_INSERT_ERROR:', {
        roomId,
        userId: user.id,
        code: insertErr.code,
        message: insertErr.message,
      });
      const refunded = await refundIfCharged(adminClient, roomId, user.id, access);
      return jsonResponse({ ok: false, error: 'REPORT_CREATE_FAILED', refunded }, 500);
    }

    const wonLock = Array.isArray(insertedRows) && insertedRows.length > 0;
    if (wonLock) {
      const created = normalizeReportRow(
        insertedRows[0] as Record<string, unknown>,
        insertSchemaMissing,
      )!;
      scheduleBackground(
        runAiCommentary(adminClient, roomId, user.id, created.facts_json, created.started_at),
      );
      return jsonResponse(await formatReportPayload(adminClient, created, access), 200);
    }

    // Concurrent request created this user's report row first -> re-read & return cleanly (0 duplicate Gemini calls!)
    const racedReport = await fetchReportRow(adminClient, roomId, user.id);
    if (racedReport) {
      const hydrated = await maybeBackfillLegacyAudio(adminClient, racedReport, user.id);
      return jsonResponse(await formatReportPayload(adminClient, hydrated, access), 200);
    }

    const refunded = await refundIfCharged(adminClient, roomId, user.id, access);
    return jsonResponse({ ok: false, error: 'REPORT_STATE_UNAVAILABLE', refunded }, 500);
  } catch (err) {
    console.error('[analyze-god-eye] UNHANDLED_ERROR:', err);
    return jsonResponse(
      { ok: false, error: err instanceof Error ? err.message : 'INTERNAL_SERVER_ERROR' },
      500,
    );
  }
});
