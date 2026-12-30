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
const ZOMBIE_LOCK_MS = 45_000;
const AUDIO_ZOMBIE_LOCK_MS = 45_000;
const AUDIO_SIGNED_URL_EXPIRES_SEC = 3600;
const MAX_FREE_RETRIES = 3;
const REPORT_SELECT_COLUMNS =
  'room_id, status, facts_json, ai_json, model_used, retry_count, started_at, completed_at, updated_at, audio_status, audio_paths';

type AnalyzeMode = 'open' | 'poll' | 'retry';

function hasGoogleTtsApiKey(): boolean {
  return Boolean((Deno.env.get('GOOGLE_TTS_API_KEY') ?? '').trim());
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
    let readyQuery = adminClient
      .from('match_god_eye_reports')
      .update({
        status: 'ready',
        ai_json: aiJson,
        model_used: modelUsed,
        completed_at: nowIso,
        audio_status: initialAudioStatus,
        audio_paths: null,
        updated_at: nowIso,
      })
      .eq('room_id', roomId)
      .eq('status', 'generating');
    if (expectedStartedAt) {
      readyQuery = readyQuery.eq('started_at', expectedStartedAt);
    }
    const { data: savedRow, error: readyErr } = await readyQuery
      .select('room_id')
      .maybeSingle();

    if (readyErr) {
      console.error('[analyze-god-eye] SAVE_READY_ERROR:', {
        roomId,
        code: readyErr.code,
        message: readyErr.message,
      });
      return;
    }

    if (savedRow && ttsEnabled) {
      await synthesizeAndCacheReportAudio(adminClient, roomId, aiJson, {
        requireGeneratingStatus: true,
      });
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
      model,
      fallbackReason,
      message: err instanceof Error ? err.message : String(err),
    });

    try {
      const fallbackJson = buildRuleBasedFallbackAiJson(factsJson, fallbackReason);
      const nowIso = new Date().toISOString();
      let fbQuery = adminClient
        .from('match_god_eye_reports')
        .update({
          status: 'fallback',
          ai_json: fallbackJson,
          model_used: 'rule-based-fallback',
          audio_status: initialAudioStatus,
          audio_paths: null,
          updated_at: nowIso,
        })
        .eq('room_id', roomId)
        .eq('status', 'generating');
      if (expectedStartedAt) {
        fbQuery = fbQuery.eq('started_at', expectedStartedAt);
      }
      const { data: savedFallbackRow, error: fbErr } = await fbQuery
        .select('room_id')
        .maybeSingle();

      if (fbErr) {
        console.error('[analyze-god-eye] SAVE_FALLBACK_ERROR:', {
          roomId,
          code: fbErr.code,
          message: fbErr.message,
        });
        return;
      }

      if (savedFallbackRow && ttsEnabled) {
        await synthesizeAndCacheReportAudio(adminClient, roomId, fallbackJson, {
          requireGeneratingStatus: true,
        });
      }
    } catch (innerErr) {
      console.error('[analyze-god-eye] FALLBACK_UNEXPECTED_ERROR:', {
        roomId,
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
  currentStartedAt: string | null,
): Promise<MatchGodEyeReportRow | null> {
  if (!isZombieLockExpired(currentStartedAt)) return null;

  const nowIso = new Date().toISOString();
  const zombieCutoffIso = new Date(Date.now() - ZOMBIE_LOCK_MS).toISOString();

  const query = adminClient
    .from('match_god_eye_reports')
    .update({
      started_at: nowIso,
      updated_at: nowIso,
    })
    .eq('room_id', roomId)
    .eq('status', 'generating');

  const guarded = currentStartedAt
    ? query.lt('started_at', zombieCutoffIso)
    : query.is('started_at', null);

  const { data, error } = await guarded
    .select(REPORT_SELECT_COLUMNS)
    .maybeSingle();

  if (error) {
    console.error('[analyze-god-eye] ZOMBIE_RECOVERY_ERROR:', {
      roomId,
      code: error.code,
      message: error.message,
    });
    return null;
  }

  return (data as MatchGodEyeReportRow | null) ?? null;
}

async function fetchReportRow(
  adminClient: SupabaseClient,
  roomId: string,
): Promise<MatchGodEyeReportRow | null> {
  const { data, error } = await adminClient
    .from('match_god_eye_reports')
    .select(REPORT_SELECT_COLUMNS)
    .eq('room_id', roomId)
    .limit(1)
    .maybeSingle();

  if (error) {
    throw error;
  }
  return (data as MatchGodEyeReportRow | null) ?? null;
}

/**
 * Quietly backfills Leda TTS audio for legacy `ready`/`fallback` reports whose
 * `audio_status` is still `'pending'`, and also releases stale audio locks (> 45s).
 */
async function maybeBackfillLegacyAudio(
  adminClient: SupabaseClient,
  report: MatchGodEyeReportRow,
): Promise<MatchGodEyeReportRow> {
  if (report.status === 'generating' || !report.ai_json) {
    return report;
  }

  // Safety guard: release crashed audio_status='generating' older than 45s
  if (report.audio_status === 'generating' && report.updated_at) {
    const updatedMs = Date.parse(report.updated_at);
    if (Number.isFinite(updatedMs) && Date.now() - updatedMs >= AUDIO_ZOMBIE_LOCK_MS) {
      const nowIso = new Date().toISOString();
      const { data: unstuck } = await adminClient
        .from('match_god_eye_reports')
        .update({ audio_status: 'unavailable', updated_at: nowIso })
        .eq('room_id', report.room_id)
        .eq('audio_status', 'generating')
        .select(REPORT_SELECT_COLUMNS)
        .maybeSingle();
      return (unstuck as MatchGodEyeReportRow | null) ?? { ...report, audio_status: 'unavailable' };
    }
    return report;
  }

  if (report.audio_status !== 'pending') {
    return report;
  }

  const nowIso = new Date().toISOString();
  if (!hasGoogleTtsApiKey()) {
    const { data: markedUnavailable } = await adminClient
      .from('match_god_eye_reports')
      .update({ audio_status: 'unavailable', updated_at: nowIso })
      .eq('room_id', report.room_id)
      .eq('audio_status', 'pending')
      .select(REPORT_SELECT_COLUMNS)
      .maybeSingle();
    return (
      (markedUnavailable as MatchGodEyeReportRow | null) ?? {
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
    .eq('audio_status', 'pending')
    .select(REPORT_SELECT_COLUMNS)
    .maybeSingle();

  if (claimErr) {
    console.error('[analyze-god-eye] AUDIO_BACKFILL_CLAIM_ERROR:', {
      roomId: report.room_id,
      code: claimErr.code,
      message: claimErr.message,
    });
    return report;
  }

  if (claimed) {
    const updatedRow = claimed as MatchGodEyeReportRow;
    scheduleBackground(
      synthesizeAndCacheReportAudio(adminClient, updatedRow.room_id, updatedRow.ai_json!, {
        requireGeneratingStatus: true,
      }),
    );
    return updatedRow;
  }

  const latest = await fetchReportRow(adminClient, report.room_id);
  return latest ?? report;
}

/**
 * Generates 1-hour signed download URLs in parallel for every cached highlight MP3
 * inside the strictly private `god-eye-audio` bucket.
 */
async function signAudioUrls(
  adminClient: SupabaseClient,
  audioPaths: Record<string, string> | null | undefined,
): Promise<Record<string, string>> {
  if (!audioPaths || typeof audioPaths !== 'object') return {};

  const entries = Object.entries(audioPaths).filter(
    ([highlightId, objectPath]) =>
      typeof highlightId === 'string' &&
      highlightId.length > 0 &&
      typeof objectPath === 'string' &&
      objectPath.length > 0,
  );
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

async function formatReportPayload(
  adminClient: SupabaseClient,
  report: MatchGodEyeReportRow,
  access?: ConsumeGodEyeAccessResult,
): Promise<Record<string, unknown>> {
  const retryCount = Math.max(0, Number(report.retry_count) || 0);
  const audioStatus: GodEyeAudioStatus = report.audio_status ?? 'pending';
  const audioUrls =
    report.status !== 'generating' && report.audio_paths
      ? await signAudioUrls(adminClient, report.audio_paths)
      : {};

  const base: Record<string, unknown> = {
    ok: true,
    status: report.status,
    facts_json: report.facts_json,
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
    // MODE B: `poll` (Zero-Trust unlock check -> status poll + 45s zombie recovery)
    // ========================================================================
    if (mode === 'poll') {
      const unlocked = await hasUserUnlockedReport(adminClient, roomId, user.id);
      if (!unlocked) {
        return jsonResponse({ ok: false, error: 'FORBIDDEN' }, 403);
      }

      const report = await fetchReportRow(adminClient, roomId);
      if (!report) {
        return jsonResponse({ ok: false, error: 'REPORT_NOT_FOUND' }, 404);
      }

      if (report.status === 'generating' && isZombieLockExpired(report.started_at)) {
        const recovered = await tryRecoverZombieLock(adminClient, roomId, report.started_at);
        if (recovered) {
          scheduleBackground(
            runAiCommentary(adminClient, roomId, recovered.facts_json, recovered.started_at),
          );
          return jsonResponse(await formatReportPayload(adminClient, recovered), 200);
        }
      }

      const hydratedReport = await maybeBackfillLegacyAudio(adminClient, report);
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

      const report = await fetchReportRow(adminClient, roomId);
      if (!report) {
        return jsonResponse({ ok: false, error: 'REPORT_NOT_FOUND' }, 404);
      }

      if (report.status === 'ready') {
        const hydrated = await maybeBackfillLegacyAudio(adminClient, report);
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

        let updateQuery = adminClient
          .from('match_god_eye_reports')
          .update({
            status: 'generating',
            retry_count: curRetryCount + 1,
            started_at: nowIso,
            audio_status: 'pending',
            audio_paths: null,
            updated_at: nowIso,
          })
          .eq('room_id', roomId)
          .eq('status', report.status)
          .eq('retry_count', curRetryCount)
          .lt('retry_count', MAX_FREE_RETRIES);

        if (report.status === 'generating') {
          updateQuery = report.started_at
            ? updateQuery.lt('started_at', zombieCutoffIso)
            : updateQuery.is('started_at', null);
        }

        const { data: lockedRow, error: lockErr } = await updateQuery
          .select(REPORT_SELECT_COLUMNS)
          .maybeSingle();

        if (lockErr) {
          console.error('[analyze-god-eye] RETRY_LOCK_ERROR:', {
            roomId,
            code: lockErr.code,
            message: lockErr.message,
          });
          return jsonResponse({ ok: false, error: 'RETRY_LOCK_FAILED' }, 500);
        }

        if (lockedRow) {
          const updated = lockedRow as MatchGodEyeReportRow;
          scheduleBackground(
            runAiCommentary(adminClient, roomId, updated.facts_json, updated.started_at),
          );
          return jsonResponse(await formatReportPayload(adminClient, updated), 200);
        }

        // Another concurrent request won the CAS lock -> re-read & return without duplicate Gemini call
        const latest = await fetchReportRow(adminClient, roomId);
        if (latest) {
          return jsonResponse(await formatReportPayload(adminClient, latest), 200);
        }
      }

      // Still freshly generating (< 45s)
      return jsonResponse(await formatReportPayload(adminClient, report), 200);
    }

    // ========================================================================
    // MODE A: `open` (Atomic quota/unlock -> cached OR 0.3s facts + bg AI)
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

    // Check shared per-room report cache first
    const existingReport = await fetchReportRow(adminClient, roomId);
    if (existingReport) {
      if (existingReport.status === 'ready') {
        const hydrated = await maybeBackfillLegacyAudio(adminClient, existingReport);
        return jsonResponse(await formatReportPayload(adminClient, hydrated, access), 200);
      }

      if (existingReport.status === 'generating') {
        if (isZombieLockExpired(existingReport.started_at)) {
          const recovered = await tryRecoverZombieLock(
            adminClient,
            roomId,
            existingReport.started_at,
          );
          if (recovered) {
            scheduleBackground(
              runAiCommentary(adminClient, roomId, recovered.facts_json, recovered.started_at),
            );
            return jsonResponse(await formatReportPayload(adminClient, recovered, access), 200);
          }
        }
        return jsonResponse(await formatReportPayload(adminClient, existingReport, access), 200);
      }

      // `status === 'fallback'`
      const hydratedFallback = await maybeBackfillLegacyAudio(adminClient, existingReport);
      return jsonResponse(await formatReportPayload(adminClient, hydratedFallback, access), 200);
    }

    // First-ever generation for this room: build deterministic `facts_json` synchronously (< 0.3s)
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
          .select('seat_index, nickname, is_bot, finish_rank, lp_delta')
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

      factsJson = buildGodEyeFactsJson({
        roomId,
        matchType: roomRes.data.is_ranked ? 'ranked' : 'friendly',
        handLogs: handLogsRes.data as MatchHandLogDbRow[],
        players: playersRes.data as RoomPlayerStandingInput[],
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

    // Atomic room lock via `ON CONFLICT (room_id) DO NOTHING` (`ignoreDuplicates: true`)
    const nowIso = new Date().toISOString();
    const { data: insertedRows, error: insertErr } = await adminClient
      .from('match_god_eye_reports')
      .upsert(
        {
          room_id: roomId,
          status: 'generating',
          facts_json: factsJson,
          ai_json: null,
          model_used: null,
          retry_count: 0,
          started_at: nowIso,
          completed_at: null,
          audio_status: 'pending',
          audio_paths: null,
          updated_at: nowIso,
        },
        {
          onConflict: 'room_id',
          ignoreDuplicates: true,
        },
      )
      .select(REPORT_SELECT_COLUMNS);

    if (insertErr) {
      console.error('[analyze-god-eye] REPORT_INSERT_ERROR:', {
        roomId,
        code: insertErr.code,
        message: insertErr.message,
      });
      const refunded = await refundIfCharged(adminClient, roomId, user.id, access);
      return jsonResponse({ ok: false, error: 'REPORT_CREATE_FAILED', refunded }, 500);
    }

    const wonLock = Array.isArray(insertedRows) && insertedRows.length > 0;
    if (wonLock) {
      const created = insertedRows[0] as MatchGodEyeReportRow;
      scheduleBackground(
        runAiCommentary(adminClient, roomId, created.facts_json, created.started_at),
      );
      return jsonResponse(await formatReportPayload(adminClient, created, access), 200);
    }

    // Concurrent request created the report row first -> re-read & return cleanly (0 duplicate Gemini calls!)
    const racedReport = await fetchReportRow(adminClient, roomId);
    if (racedReport) {
      const hydrated = await maybeBackfillLegacyAudio(adminClient, racedReport);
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
