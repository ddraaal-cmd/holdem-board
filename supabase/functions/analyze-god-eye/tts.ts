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

// ============================================================================
// Step 4-4.1: Deterministic Korean Pronunciation Normalizer for Chirp 3 HD Leda
//   - Applied STRICTLY before sending text to Google Cloud TTS API.
//   - NEVER mutates `ai_json` stored in DB or rendered on screen.
// ============================================================================

const SINO_DIGITS = ['영', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'] as const;

const NATIVE_DETERMINERS: Readonly<Record<number, string>> = {
  1: '한',
  2: '두',
  3: '세',
  4: '네',
  5: '다섯',
  6: '여섯',
  7: '일곱',
  8: '여덟',
  9: '아홉',
  10: '열',
  11: '열한',
  12: '열두',
};

const NUMERIC_CARD_RANK_SPEECH: Readonly<Record<string, string>> = {
  '2': '이',
  '3': '삼',
  '4': '사',
  '5': '오',
  '6': '육',
  '7': '칠',
  '8': '팔',
  '9': '구',
  '10': '십',
};

const NAMED_CARD_RANK_SPEECH: Readonly<Record<string, string>> = {
  A: '에이스',
  에이스: '에이스',
  K: '킹',
  킹: '킹',
  Q: '퀸',
  퀸: '퀸',
  J: '잭',
  잭: '잭',
  T: '텐',
  텐: '텐',
};

const PARTICLE_AFTER_VOWEL_PAE: Readonly<Record<string, string>> = {
  으로: '로',
  로: '로',
  을: '를',
  를: '를',
  가: '가',
  이: '가',
  에: '에',
  와: '와',
  과: '와',
  도: '도',
};

function chunk4ToKoreanSino(n: number): string {
  if (n <= 0) return '';
  const thousands = Math.floor(n / 1000);
  const hundreds = Math.floor((n % 1000) / 100);
  const tens = Math.floor((n % 100) / 10);
  const ones = n % 10;

  let out = '';
  if (thousands > 0) out += (thousands === 1 ? '' : SINO_DIGITS[thousands]) + '천';
  if (hundreds > 0) out += (hundreds === 1 ? '' : SINO_DIGITS[hundreds]) + '백';
  if (tens > 0) out += (tens === 1 ? '' : SINO_DIGITS[tens]) + '십';
  if (ones > 0) out += SINO_DIGITS[ones];
  return out;
}

/**
 * Converts a non-negative integer into natural Korean Sino-Korean numerals
 * (omitting awkward leading `일` before `천`/`백`/`십`/`만`):
 *   - `1040` -> `'천사십'`
 *   - `2040` -> `'이천사십'`
 *   - `2735` -> `'이천칠백삼십오'`
 *   - `10500` -> `'만 오백'`
 *   - `120000` -> `'십이만'`
 */
export function numberToKoreanSino(value: number): string {
  if (!Number.isFinite(value)) return '';
  const absInt = Math.floor(Math.abs(value));
  if (absInt === 0) return '영';

  const bigUnits = ['', '만', '억', '조', '경'] as const;
  const chunks: number[] = [];
  let rem = absInt;
  while (rem > 0) {
    chunks.push(rem % 10000);
    rem = Math.floor(rem / 10000);
  }

  const parts: string[] = [];
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const chunk = chunks[i];
    if (chunk === 0) continue;

    const unit = bigUnits[i] ?? '';
    // Omit awkward leading `일` for `만` when it is the highest unit (`10,500` -> `만 오백`)
    if (i === 1 && chunk === 1 && chunks.length === 2) {
      parts.push('만');
    } else {
      parts.push(`${chunk4ToKoreanSino(chunk)}${unit}`);
    }
  }

  return parts.join(' ');
}

function isNumericCardRank(token: string): boolean {
  return Object.prototype.hasOwnProperty.call(NUMERIC_CARD_RANK_SPEECH, token);
}

function mapCardRankToken(token: string, pairedWithNumericOnly: boolean): string {
  const upper = token.toUpperCase();
  if (token === '10') {
    return pairedWithNumericOnly ? '십' : '텐';
  }
  if (Object.prototype.hasOwnProperty.call(NUMERIC_CARD_RANK_SPEECH, token)) {
    return NUMERIC_CARD_RANK_SPEECH[token];
  }
  return NAMED_CARD_RANK_SPEECH[token] ?? NAMED_CARD_RANK_SPEECH[upper] ?? token;
}

const ORDER_NUMBER_NOUN_LOOKAHEAD =
  /^\s*(?:핸드|자리|좌석|시트|플레이어|유저|참가자|테이블|방|타자|선수|카드|명장면|장면|라운드|레벨)/;

const INTEGER_SPACE_BEFORE_UNIT =
  /^(?:칩|원|달러|점|위|번|핸드|초|분|시간|일|배|명|장|판|개|회|퍼센트|비비|엘피|포켓|하이|스트레이트|플러시|풀하우스|포카드|트리플|투페어|원페어|카드|패|조합)/;

/**
 * Converts display Korean commentary into 100% pure spoken Korean script for
 * Google Cloud Chirp 3 HD (Leda), preventing misreads like "마이너스",
 * "팔에서 사로", awkward comma numbers, or raw English abbreviations.
 *
 * Strictly ordered 6-stage deterministic pipeline:
 *   1) Strip emojis, markdown, trump suit symbols; expand parentheses cleanly
 *   2) Replace card hyphen/slash pairs (`8-4`, `10-9`, `잭-8`, `에이스-10`, `A-K`, ...)
 *   3) Replace decimal numbers (`2.5배` -> `이 점 오 배`, `1.8` -> `일 점 팔`)
 *   4) Replace native Korean quantity counters 1..12 (`2장` -> `두 장`, `3명` -> `세 명`, `1번째` -> `첫 번째`, `3x` -> `세 배`)
 *   5) Replace all comma-formatted / plain integers with Sino-Korean numerals (`2,040칩` -> `이천사십 칩`)
 *   6) Replace poker abbreviations (`%`, `BB`, `LP`, `MVP`, `AI`, `vs`) & eliminate ALL leftover `-`/`~`
 */
export function normalizeTextForKoreanTTS(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return '';

  let text = rawText;

  // --------------------------------------------------------------------------
  // Stage 1: Strip emojis, markdown, trump suit symbols & unpack parentheses
  // --------------------------------------------------------------------------
  text = text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uFE0E\uFE0F]/g, '')
    .replace(/[♠♥♦♣♤♡♢♧]/g, '')
    .replace(/(\w)_(\w)/g, '$1 $2')
    .replace(/[*_#`]+/g, '')
    .replace(/\s*\(\s*([^()]+?)\s*\)\s*/g, ', $1, ')
    .replace(/[()]/g, ' ');

  // --------------------------------------------------------------------------
  // Stage 2: Card rank hyphen/slash pairs FIRST (prevent "마이너스" / "~에서 ~")
  //   Examples:
  //     `패 8-4로` -> `패 팔, 사 패로`
  //     `10-9로` -> `십, 구 패로`
  //     `8-4 패로` -> `팔, 사 패로` (no duplicate `패`)
  //     `잭-8` -> `잭 팔`
  //     `에이스-10` -> `에이스 텐`
  //     `킹-퀸` -> `킹 퀸`
  //     `A-K`, `K-Q`, `J-8` -> `에이스 킹`, `킹 퀸`, `잭 팔`
  // --------------------------------------------------------------------------
  const cardPairRegex =
    /(?<![A-Za-z0-9가-힣])(에이스|킹|퀸|잭|텐|10|[AKQJT]|[2-9])\s*[-–—/]\s*(에이스|킹|퀸|잭|텐|10|[AKQJT]|[2-9])(?![A-Za-z0-9])/g;

  text = text.replace(cardPairRegex, (fullMatch, rawR1: string, rawR2: string, offset: number, src: string) => {
    const afterStart = offset + fullMatch.length;
    const afterSlice = src.slice(afterStart);

    // Do NOT treat numeric quantity ranges like `2-3명`, `3-4판`, `2-3초` as hole cards
    const bothNumeric = isNumericCardRank(rawR1) && isNumericCardRank(rawR2);
    if (bothNumeric && /^(?:명|장|판|개|배|번째|회|초|분|시간|일|위|칩|핸드|원|달러|퍼센트|%)/.test(afterSlice)) {
      return fullMatch;
    }

    const r1 = mapCardRankToken(rawR1, bothNumeric);
    const r2 = mapCardRankToken(rawR2, bothNumeric);

    if (bothNumeric) {
      // Check if already followed by `패`/`카드`/`조합` -> avoid duplicate `패`
      if (/^\s*(?:패|카드|조합)/.test(afterSlice)) {
        return `${r1}, ${r2}`;
      }
      // If a Korean particle immediately follows (`로`, `을`, `를`, `가`, `이`, `에`, `와`, `과`, `도`),
      // mark for post-pass particle reinforcement (`팔, 사 패로`, `십, 구 패로`)
      const particleMatch = afterSlice.match(
        /^(으로|로|을|를|가|이|에|와|과|도)(?=$|[\s,.!?…]|(?:는|도|만|서)(?:$|[\s,.!?…]))/,
      );
      if (particleMatch) {
        return `${r1}, ${r2} __PAE_MARKER__`;
      }
      return `${r1}, ${r2}`;
    }

    return `${r1} ${r2}`;
  });

  // Resolve `__PAE_MARKER__` + attached particle with proper vowel-ending particle agreement
  text = text.replace(
    /__PAE_MARKER__(으로|로|을|를|가|이|에|와|과|도)(?=$|[\s,.!?…]|(?:는|도|만|서)(?:$|[\s,.!?…]))/g,
    (_m, particle: string) => `패${PARTICLE_AFTER_VOWEL_PAE[particle] ?? particle}`,
  );
  text = text.replace(/\s*__PAE_MARKER__/g, '');

  // Also handle card pairs directly following Korean nouns without space?
  // Note: `(?<![A-Za-z0-9가-힣])` above prevents matching inside words like `박킹-퀸`,
  // while `패 8-4로` has a space before `8` so it matches cleanly!

  // --------------------------------------------------------------------------
  // Stage 3: Decimal numbers (`2.5배` -> `이 점 오 배`, `1.8` -> `일 점 팔`)
  // --------------------------------------------------------------------------
  text = text.replace(
    /(?<![0-9,])(\d{1,3}(?:,\d{3})*|\d+)\.(\d+)(?![0-9])([xX])?/g,
    (_match, rawInt: string, rawFrac: string, multX: string | undefined, offset: number, src: string) => {
      const intNum = Number(rawInt.replace(/,/g, ''));
      const intKor = numberToKoreanSino(intNum);
      const fracKor = rawFrac
        .split('')
        .map((ch) => SINO_DIGITS[Number(ch)] ?? ch)
        .join('');
      const base = `${intKor} 점 ${fracKor}`;
      if (multX) {
        return `${base} 배`;
      }
      const nextChar = src[offset + _match.length] ?? '';
      if (nextChar && /[가-힣%]/.test(nextChar)) {
        return `${base} `;
      }
      return base;
    },
  );

  // --------------------------------------------------------------------------
  // Stage 4: Native Korean quantity counters (1..12) + `3x` -> `세 배`
  //   - `1번째` -> `첫 번째`, `2번째` -> `두 번째`, `3번째` -> `세 번째`
  //   - `1명`..`12명`, `2장`, `3명`, `4배`, `2판`, `3개`
  //   - `3번 핸드` / `1번 자리` stays Sino-Korean (`삼 번 핸드`), while standalone
  //     counts (`1번`, `2번` without order noun) become `한 번`, `두 번`
  // --------------------------------------------------------------------------
  // 4a. `3x` / `2x` multipliers
  text = text.replace(
    /(?<![0-9,])(\d+)\s*[xX](?![A-Za-z0-9])/g,
    (_match, rawN: string) => {
      const n = Number(rawN);
      if (n >= 1 && n <= 12 && NATIVE_DETERMINERS[n]) {
        return `${NATIVE_DETERMINERS[n]} 배`;
      }
      return `${numberToKoreanSino(n)} 배`;
    },
  );

  // 4b. `1번째`..`12번째`
  text = text.replace(
    /(?<![0-9,])(1[0-2]|[1-9])\s*번째/g,
    (_match, rawN: string) => {
      const n = Number(rawN);
      const prefix = n === 1 ? '첫' : NATIVE_DETERMINERS[n];
      return `${prefix} 번째`;
    },
  );

  // 4c. Native counters (`명`, `장`, `판`, `개`, `배`) — also matches followed by Korean particles (`3명이`, `2장을`, `4배로`)
  text = text.replace(
    /(?<![0-9,])(1[0-2]|[1-9])\s*(명|장|판|개|배)(?=$|[\s,.!?…]|(?:이|가|은|는|을|를|의|에|에서|으로|로|와|과|도|만|까지|부터|이나|나|씩|째|중|다))/g,
    (_match, rawN: string, unit: string) => {
      const n = Number(rawN);
      return `${NATIVE_DETERMINERS[n]} ${unit}`;
    },
  );

  // 4d. `1번`..`12번`: count (`한 번`, `두 번`) vs order number (`3번 핸드` -> `삼 번 핸드`)
  text = text.replace(
    /(?<![0-9,])(1[0-2]|[1-9])\s*번(?!째)/g,
    (fullMatch, rawN: string, offset: number, src: string) => {
      const afterSlice = src.slice(offset + fullMatch.length);
      if (ORDER_NUMBER_NOUN_LOOKAHEAD.test(afterSlice)) {
        // Order number -> let Stage 5 convert to Sino-Korean (`삼 번 핸드`, `일 번 자리`)
        return `${rawN} 번`;
      }
      // Do not falsely match compound words starting with `번` like `번호`, `번개`
      if (/^[가-힣]/.test(afterSlice) && !/^(?:만|더|씩|이나|정도|연속|만에|이상|이하|넘게|밖에|째|도|은|는|이|가|을|를)/.test(afterSlice)) {
        return fullMatch;
      }
      const n = Number(rawN);
      return `${NATIVE_DETERMINERS[n]} 번`;
    },
  );

  // --------------------------------------------------------------------------
  // Stage 5: All integers (including comma-formatted like `2,040`, `120,000`)
  // --------------------------------------------------------------------------
  text = text.replace(
    /(?<![0-9,])(\d{1,3}(?:,\d{3})+|\d+)(?![0-9,])/g,
    (fullMatch, rawNum: string, offset: number, src: string) => {
      const n = Number(rawNum.replace(/,/g, ''));
      const sino = numberToKoreanSino(n);
      const afterSlice = src.slice(offset + fullMatch.length);
      if (afterSlice && INTEGER_SPACE_BEFORE_UNIT.test(afterSlice)) {
        return `${sino} `;
      }
      return sino;
    },
  );

  // --------------------------------------------------------------------------
  // Stage 6: Poker abbreviations & total elimination of remaining `-` / `~`
  // --------------------------------------------------------------------------
  text = text
    .replace(/\s*%/g, ' 퍼센트')
    .replace(/(?<![A-Za-z])BB(?![A-Za-z])/gi, ' 비비')
    .replace(/(?<![A-Za-z])LP(?![A-Za-z])/gi, ' 엘피')
    .replace(/(?<![A-Za-z])MVP(?![A-Za-z])/gi, ' 엠브이피')
    .replace(/(?<![A-Za-z])AI(?![A-Za-z])/gi, ' 에이아이')
    .replace(/(?<![A-Za-z])vs(?![A-Za-z])/gi, ' 대 ')
    // Eliminate ANY remaining hyphens/dashes/tildes so Chirp 3 HD NEVER says "마이너스"
    .replace(/\s*[-–—−~]\s*/g, ', ')
    .replace(/\s*\/\s*/g, ', ');

  // Final punctuation & whitespace polish
  text = text
    .replace(/,\s*,+/g, ', ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*([.!?…])/g, '$1')
    .replace(/^[\s,]+/, '')
    .replace(/[\s,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  return text;
}

/**
 * Joins a highlight's short `witty_title` and `commentary` and runs the Korean TTS
 * pronunciation normalizer so Google Cloud Chirp 3 HD receives 100% pure spoken Korean.
 * (Original `ai_json` displayed in UI is NEVER modified.)
 */
export function buildHighlightNarrationText(highlight: Pick<GodEyeAiHighlight, 'witty_title' | 'commentary'>): string {
  const title = normalizeTextForKoreanTTS(highlight.witty_title ?? '');
  const body = normalizeTextForKoreanTTS(highlight.commentary ?? '');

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

  const normalizedText = normalizeTextForKoreanTTS(text);
  if (!normalizedText) {
    throw new Error('EMPTY_TTS_TEXT');
  }

  const voiceName = options.voiceName?.trim() || DEFAULT_TTS_VOICE;
  const timeoutMs = options.timeoutMs ?? TTS_REQUEST_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;

  const url = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(apiKey)}`;
  const body = buildGoogleTtsRequestBody(normalizedText, voiceName);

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
