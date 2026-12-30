import type { GodEyeAiHighlight, GodEyeAiJson, GodEyeAudioStatus } from './types.ts';

/**
 * Minimal structural subset of `SupabaseClient` required by `tts.ts`.
 * Keeps `tts.ts` 100% runtime-portable across Deno Edge Runtime and Vitest/Node
 * without needing a `npm:` specifier inside the helper module.
 */
export interface TtsAdminClientLike {
  // deno-lint-ignore no-explicit-any
  from: (table: string) => any;
  storage: {
    from: (bucketId: string) => {
      upload: (
        path: string,
        fileBody: Uint8Array,
        fileOptions?: { upsert?: boolean; contentType?: string },
      ) => Promise<{ data: unknown; error: { message: string } | null }>;
    };
  };
}

export const DEFAULT_TTS_VOICE = 'ko-KR-Chirp3-HD-Leda';
export const TTS_BUCKET_NAME = 'god-eye-audio';
export const TTS_REQUEST_TIMEOUT_MS = 12_000;
/** Hard monthly free-tier safety cap (1,200 reports/month ≈ safely under 1M chars/month = 0 KRW). */
export const MONTHLY_FREE_TTS_REPORT_LIMIT = 1200;

export function getUtcMonthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
}

export interface GoogleTtsRequestBody {
  input: {
    text: string;
  };
  voice: {
    languageCode: 'ko-KR';
    name: string;
  };
  audioConfig: {
    audioEncoding: 'MP3';
  };
}

export interface SynthesizeHighlightOptions {
  apiKey: string;
  voiceName?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SynthesizeAndCacheOptions {
  apiKey?: string;
  voiceName?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Optional guard: only persist if row still has `audio_status === 'generating'`. */
  requireGeneratingStatus?: boolean;
  /** Override monthly free-tier safety cap for testing (defaults to 1,200). */
  monthlyLimit?: number;
  /** Override current UTC timestamp for deterministic testing. */
  now?: Date;
}

export interface SynthesizeAndCacheResult {
  audio_status: GodEyeAudioStatus;
  audio_paths: Record<string, string> | null;
}

function readEnv(key: string): string {
  const denoObj = (globalThis as unknown as { Deno?: { env?: { get?: (k: string) => string | undefined } } }).Deno;
  return denoObj?.env?.get?.(key)?.trim() ?? '';
}

function stripNonSpokenSymbols(raw: string): string {
  return raw
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uFE0E\uFE0F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Joins a highlight's short `witty_title` and `commentary` into clean plain Korean
 * narration text for Chirp 3 HD (NO SSML, NO emoji artifacts, natural sentence break).
 */
export function buildHighlightNarrationText(highlight: Pick<GodEyeAiHighlight, 'witty_title' | 'commentary'>): string {
  const title = stripNonSpokenSymbols(highlight.witty_title ?? '');
  const body = stripNonSpokenSymbols(highlight.commentary ?? '');

  if (!body) return title;
  if (!title) return body;
  if (body.startsWith(title)) return body;

  const sep = /[.!?…]$/.test(title) ? ' ' : '. ';
  return `${title}${sep}${body}`;
}

/**
 * Builds the Google Cloud Text-to-Speech v1 request payload for Chirp 3 HD.
 * CRITICAL: Chirp 3 HD does NOT support `pitch` — never include `pitch` in `audioConfig`.
 */
export function buildGoogleTtsRequestBody(
  text: string,
  voiceName: string = DEFAULT_TTS_VOICE,
): GoogleTtsRequestBody {
  const resolvedVoice = voiceName.trim() || DEFAULT_TTS_VOICE;
  return {
    input: { text },
    voice: {
      languageCode: 'ko-KR',
      name: resolvedVoice,
    },
    audioConfig: {
      audioEncoding: 'MP3',
    },
  };
}

/**
 * Pure Web-API base64 decoder (`atob` -> `Uint8Array`) compatible with both Deno & Node/Vitest.
 */
export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const normalized = base64.replace(/\s+/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Synthesizes a single Korean narration script into MP3 bytes using Google Cloud
 * Chirp 3 HD (`ko-KR-Chirp3-HD-Leda`) with a strict 12s `AbortController` timeout.
 */
export async function synthesizeSingleHighlightMp3(
  text: string,
  options: SynthesizeHighlightOptions,
): Promise<Uint8Array> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new Error('MISSING_GOOGLE_TTS_API_KEY');
  }

  const trimmedText = text.trim();
  if (!trimmedText) {
    throw new Error('EMPTY_TTS_TEXT');
  }

  const voiceName = options.voiceName?.trim() || DEFAULT_TTS_VOICE;
  const timeoutMs = options.timeoutMs ?? TTS_REQUEST_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;

  const url = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(apiKey)}`;
  const body = buildGoogleTtsRequestBody(trimmedText, voiceName);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errSnippet = (await response.text().catch(() => '')).slice(0, 260);
      throw new Error(`GOOGLE_TTS_HTTP_${response.status}: ${errSnippet}`);
    }

    const payload = (await response.json()) as { audioContent?: unknown };
    if (typeof payload?.audioContent !== 'string' || payload.audioContent.trim().length === 0) {
      throw new Error('GOOGLE_TTS_EMPTY_AUDIO_CONTENT');
    }

    const bytes = decodeBase64ToUint8Array(payload.audioContent);
    if (bytes.byteLength === 0) {
      throw new Error('GOOGLE_TTS_ZERO_BYTES');
    }
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pre-synthesizes all highlight narrations in parallel (`Promise.allSettled`),
 * caches each MP3 to the private `god-eye-audio` bucket (`${roomId}/${highlight_id}.mp3`),
 * and persists `audio_paths` + `audio_status` (`ready` | `unavailable`) on `match_god_eye_reports`.
 * Never throws — text reports stay 100% intact even if TTS is unconfigured or fails.
 */
export async function synthesizeAndCacheReportAudio(
  supabaseAdmin: TtsAdminClientLike,
  roomId: string,
  aiJson: GodEyeAiJson,
  options: SynthesizeAndCacheOptions = {},
): Promise<SynthesizeAndCacheResult> {
  const apiKey = (options.apiKey ?? readEnv('GOOGLE_TTS_API_KEY')).trim();
  const voiceName = (options.voiceName ?? readEnv('GOOGLE_TTS_VOICE')) || DEFAULT_TTS_VOICE;
  const requireGenerating = options.requireGeneratingStatus ?? true;

  const persistAudioState = async (
    audioStatus: GodEyeAudioStatus,
    audioPaths: Record<string, string> | null,
  ): Promise<void> => {
    try {
      let query = supabaseAdmin
        .from('match_god_eye_reports')
        .update({
          audio_status: audioStatus,
          audio_paths: audioPaths,
          updated_at: new Date().toISOString(),
        })
        .eq('room_id', roomId);

      if (requireGenerating) {
        query = query.eq('audio_status', 'generating');
      }

      const { error } = await query;
      if (error) {
        console.error('[analyze-god-eye:tts] UPDATE_AUDIO_STATE_ERROR:', {
          roomId,
          audioStatus,
          code: error.code,
          message: error.message,
        });
      }
    } catch (err) {
      console.error('[analyze-god-eye:tts] UPDATE_AUDIO_STATE_UNEXPECTED:', {
        roomId,
        audioStatus,
        err,
      });
    }
  };

  if (!apiKey) {
    await persistAudioState('unavailable', null);
    return { audio_status: 'unavailable', audio_paths: null };
  }

  const highlights = Array.isArray(aiJson?.highlights) ? aiJson.highlights : [];
  if (highlights.length === 0) {
    await persistAudioState('unavailable', null);
    return { audio_status: 'unavailable', audio_paths: null };
  }

  // Monthly 0-KRW free-tier safety cap: block Google TTS API completely once UTC monthly count >= 1,200
  const monthStartIso = getUtcMonthStartIso(options.now);
  const monthlyLimit = options.monthlyLimit ?? MONTHLY_FREE_TTS_REPORT_LIMIT;
  try {
    const { count, error: countErr } = await supabaseAdmin
      .from('match_god_eye_reports')
      .select('room_id', { count: 'exact', head: true })
      .eq('audio_status', 'ready')
      .gte('updated_at', monthStartIso);

    if (countErr || typeof count !== 'number') {
      console.error('[analyze-god-eye:tts] MONTHLY_QUOTA_CHECK_FAILED:', {
        roomId,
        monthStartIso,
        code: countErr?.code,
        message: countErr?.message,
      });
      await persistAudioState('unavailable', null);
      return { audio_status: 'unavailable', audio_paths: null };
    }

    if (count >= monthlyLimit) {
      console.warn('[analyze-god-eye:tts] MONTHLY_FREE_CAP_REACHED:', {
        roomId,
        monthlyReadyCount: count,
        monthlyLimit,
        monthStartIso,
      });
      await persistAudioState('unavailable', null);
      return { audio_status: 'unavailable', audio_paths: null };
    }
  } catch (quotaErr) {
    console.error('[analyze-god-eye:tts] MONTHLY_QUOTA_CHECK_UNEXPECTED:', {
      roomId,
      monthStartIso,
      err: quotaErr,
    });
    await persistAudioState('unavailable', null);
    return { audio_status: 'unavailable', audio_paths: null };
  }

  try {
    const settled = await Promise.allSettled(
      highlights.map(async (highlight) => {
        const highlightId = highlight.highlight_id;
        const script = buildHighlightNarrationText(highlight);
        const mp3Bytes = await synthesizeSingleHighlightMp3(script, {
          apiKey,
          voiceName,
          timeoutMs: options.timeoutMs ?? TTS_REQUEST_TIMEOUT_MS,
          fetchImpl: options.fetchImpl,
        });

        const objectPath = `${roomId}/${highlightId}.mp3`;
        const { error: uploadErr } = await supabaseAdmin.storage
          .from(TTS_BUCKET_NAME)
          .upload(objectPath, mp3Bytes, {
            upsert: true,
            contentType: 'audio/mpeg',
          });

        if (uploadErr) {
          throw new Error(`STORAGE_UPLOAD_FAILED(${objectPath}): ${uploadErr.message}`);
        }

        return { highlightId, objectPath };
      }),
    );

    const audioPaths: Record<string, string> = {};
    for (let i = 0; i < settled.length; i += 1) {
      const res = settled[i];
      if (res.status === 'fulfilled') {
        audioPaths[res.value.highlightId] = res.value.objectPath;
      } else {
        console.error('[analyze-god-eye:tts] HIGHLIGHT_TTS_FAILED:', {
          roomId,
          highlightId: highlights[i]?.highlight_id,
          voiceName,
          reason: res.reason instanceof Error ? res.reason.message : String(res.reason),
        });
      }
    }

    const hasAnyAudio = Object.keys(audioPaths).length > 0;
    const finalStatus: GodEyeAudioStatus = hasAnyAudio ? 'ready' : 'unavailable';
    const finalPaths = hasAnyAudio ? audioPaths : null;

    await persistAudioState(finalStatus, finalPaths);

    return {
      audio_status: finalStatus,
      audio_paths: finalPaths,
    };
  } catch (unexpectedErr) {
    console.error('[analyze-god-eye:tts] SYNTHESIZE_AND_CACHE_UNEXPECTED:', {
      roomId,
      message: unexpectedErr instanceof Error ? unexpectedErr.message : String(unexpectedErr),
    });
    await persistAudioState('unavailable', null);
    return {
      audio_status: 'unavailable',
      audio_paths: null,
    };
  }
}
