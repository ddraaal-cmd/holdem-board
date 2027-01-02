import {
  fixPokerBatchimParticles,
  formatGodEyeDisplayText,
  harmonizeKoreanParticle,
  hashGodEyeText,
  numberToKoreanSino,
  preprocessNicknameForTTS,
} from './textProcessing.ts';
import type { GodEyeAiHighlight, GodEyeAiJson, GodEyeAudioStatus } from './types.ts';

export {
  fixPokerBatchimParticles,
  formatGodEyeDisplayText,
  hashGodEyeText,
  numberToKoreanSino,
  preprocessNicknameForTTS,
};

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
  /** Requester user_id for per-user Storage path (`{roomId}/{userId}/{highlightId}.mp3`) and DB key. */
  requesterUserId?: string;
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
// Step 4-4.2: Deterministic 8-Stage (Step 0 -> Step 7) Korean Pronunciation
//   Normalizer for Google Cloud Chirp 3 HD (Leda)
//   - Applied STRICTLY before sending text to Google Cloud TTS API.
//   - NEVER mutates `ai_json` stored in DB or rendered on screen.
// ============================================================================

const SINO_DIGITS = ['영', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'] as const;

const NATIVE_DETERMINERS_1_TO_10: Readonly<Record<number, string>> = {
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
};

const NATIVE_ORDINAL_DETERMINERS_1_TO_19: Readonly<Record<number, string>> = {
  ...NATIVE_DETERMINERS_1_TO_10,
  11: '열한',
  12: '열두',
  13: '열세',
  14: '열네',
  15: '열다섯',
  16: '열여섯',
  17: '열일곱',
  18: '열여덟',
  19: '열아홉',
};

/**
 * Unified English-style card rank pronunciation with batchim-drop prevention:
 * - `8` -> `에이트` (prevents `에잇` batchim drop)
 * - `6` -> `씩쓰` (prevents `식스` slurring)
 * - `3` -> `쓰리` (prevents `스리` softening)
 */
const NUMERIC_CARD_RANK_SPEECH: Readonly<Record<string, string>> = {
  '2': '투',
  '3': '쓰리',
  '4': '포',
  '5': '파이브',
  '6': '씩쓰',
  '7': '세븐',
  '8': '에이트',
  '9': '나인',
  '10': '텐',
};

const CARD_SUIT_SYMBOL_SPEECH: Readonly<Record<string, string>> = {
  '♠': '스페이드',
  '♤': '스페이드',
  '♥': '하트',
  '♡': '하트',
  '♦': '다이아몬드',
  '♢': '다이아몬드',
  '♣': '클로버',
  '♧': '클로버',
};

/**
 * TTS-only Korean phonological exception dictionary (never touches UI `displayText`).
 * Prevents diphthong slurring (`ㅘ`/`ㅢ`/`ㅟ`) and unintended tensification (`건` -> `껀`)
 * discovered across live templates (`fallback.ts`, `cardSpeech.ts`, `gemini.ts`) and AI output.
 */
const KOREAN_TTS_PHONOLOGY_FIXES: ReadonlyArray<readonly [RegExp, string]> = [
  // Diphthong `ㅘ` slurring (`환상의` -> `한상의`)
  [/환상의/g, '환상적인'],
  // Unintended tensification of mono-syllabic `건` (`전부 건` -> `전부 껀`, `모두 건` -> `모두 껀`)
  [/전부\s+건(?=$|[\s,.!?…])/g, '전부 다 건'],
  [/모두\s+건(?=$|[\s,.!?…])/g, '모두 다 건'],
  // Live script (`cardSpeech.ts:113`): `무늬` diphthong `ㅢ` slurring -> natural poker term `문양`
  [/같은\s+무늬/g, '같은 문양'],
  // Live script (`fallback.ts:151`): `땀 쥔` consonant cluster + `ㅟ` tensification -> `땀을 쥔`
  [/손에\s+땀\s+쥔/g, '손에 땀을 쥔'],
  // Live script (`fallback.ts:74`): `간 큰` mono-syllabic `ㄴ+ㅋ` slurring -> `간이 큰`
  [/(?<![가-힣])간\s+큰(?=\s)/g, '간이 큰'],
  // Live script (`fallback.ts:96`): ambiguous standalone `배로 짜릿` -> `두배로 짜릿`
  [/(?<![가-힣])배로\s+짜릿/g, '두배로 짜릿'],
];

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

const POCKET_LETTER_MAP: Readonly<Record<string, { doubleName: string; pocketName: string }>> = {
  AA: { doubleName: '에이스 에이스', pocketName: '에이스 포켓' },
  KK: { doubleName: '킹 킹', pocketName: '킹 포켓' },
  QQ: { doubleName: '퀸 퀸', pocketName: '퀸 포켓' },
  JJ: { doubleName: '잭 잭', pocketName: '잭 포켓' },
  TT: { doubleName: '텐 텐', pocketName: '텐 포켓' },
};

const CLAUSE_BREAK_PARTICLES = new Set(['으로', '로', '을', '를', '이', '가', '은', '는', '에', '도']);

/**
 * Matches leading or standalone 1–2 syllable Korean exclamations (`와!`, `우와!`,
 * `오!`, `아!`, `헉!`, `크!`, `와,`, etc.) that cause Chirp 3 HD to stretch vowels.
 * Strictly requires punctuation or end-of-string immediately after the exclamation
 * so real words (`와중에`, `오늘`, `아쉽게`, `크게`) are NEVER touched.
 */
const SHORT_EXCLAMATION_REGEX =
  /(^|[.!?…]\s*)(?:우와+|와+|오+|아+|헉+|크+으?|앗+|엇+)(?:[!?,~]+|\.{2,}|…|$)\s*/g;

/**
 * Merges any TTS chunk shorter than `minLength` characters into its adjacent chunk
 * so Chirp 3 HD never synthesizes an isolated short utterance with 3–4s stretched vowels.
 */
export function mergeShortTtsChunks(chunks: readonly string[], minLength = 10): string[] {
  const cleaned = chunks.map((c) => c.trim()).filter(Boolean);
  if (cleaned.length <= 1) return cleaned;

  const result: string[] = [];
  let pendingShort = '';

  for (const chunk of cleaned) {
    const candidate = pendingShort
      ? `${pendingShort.replace(/[.!?…]+$/, '')}, ${chunk}`
      : chunk;
    pendingShort = '';

    if (candidate.length < minLength) {
      pendingShort = candidate;
    } else {
      result.push(candidate);
    }
  }

  if (pendingShort) {
    if (result.length > 0) {
      const prev = result[result.length - 1];
      const sep = /[.!?…,:]$/.test(prev) ? ' ' : ', ';
      result[result.length - 1] = `${prev}${sep}${pendingShort}`;
    } else {
      result.push(pendingShort);
    }
  }

  return result;
}

function mergeShortInternalSentences(text: string, minLength = 10): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const sentences = trimmed
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length <= 1) return trimmed;
  return mergeShortTtsChunks(sentences, minLength).join(' ');
}

function isNumericCardRank(token: string): boolean {
  return Object.prototype.hasOwnProperty.call(NUMERIC_CARD_RANK_SPEECH, token);
}

function mapCardRankToken(token: string): string {
  if (Object.prototype.hasOwnProperty.call(NUMERIC_CARD_RANK_SPEECH, token)) {
    return NUMERIC_CARD_RANK_SPEECH[token];
  }
  const upper = token.toUpperCase();
  return NAMED_CARD_RANK_SPEECH[token] ?? NAMED_CARD_RANK_SPEECH[upper] ?? token;
}

const ORDER_NUMBER_NOUN_LOOKAHEAD =
  /^\s*(?:핸드|자리|좌석|시트|플레이어|유저|참가자|테이블|방|타자|선수|카드|명장면|장면|라운드|레벨)/;

const INTEGER_SPACE_BEFORE_UNIT =
  /^(?:칩|원|달러|점|위|핸드|초|분|시간|일|회|퍼센트|비비|에스비|엘피|포켓|하이|스트레이트|플러시|풀하우스|포카드|트리플|트립스|투페어|원페어|카드|패|조합)/;

const STANDALONE_TEN_CARD_AFTER =
  /^(?:\s*(?:과|와)\s*(?:에이스|킹|퀸|잭|텐|[2-9])|\s*(?:투페어|원페어|트립스|트리플|하이|키커|페어|포켓|카드|패|풀하우스|포카드|스트레이트|플러시|탑페어|보드))/;

/**
 * Converts display Korean commentary into 100% pure spoken Korean script for
 * Google Cloud Chirp 3 HD (Leda) via a strict 8-stage deterministic pipeline:
 *   Step 0) Nickname protection (`{nickname} 님` -> PUA sentinel placeholders)
 *   Step 1) Strip emojis, markdown, trump suit symbols; expand parentheses cleanly
 *   Step 2) Colon ratios (`1:1`), pot fractions (`2/3 팟`), blinds (`50/100`), arrows (`→`/`->`)
 *   Step 3) Loanword hyphen compounds (`체크-레이즈`, `올-인`, `헤즈-업`), bet shorthands (`3-벳`, `C-벳`),
 *           pocket pairs (`AA`..`TT`, `22`..`99`), suited/offsuit shorthands (`72o`, `AKs`, `T9s`)
 *   Step 4) 2..5-card hyphen sequences (`10-9-4`, `K-7-2`, `10-9`, `8-4`, `에이스-10`, `잭-8`)
 *           with space-only separation, smart `패` reinforcement, particle batchim harmonization,
 *           and post-particle breathing comma
 *   Step 5) Standalone card-context `10` -> `텐` unification
 *   Step 6) Decimals, native Korean counters 1..19 (with leading-digit boundary guard), Sino-Korean integers
 *   Step 7) Remaining poker abbreviations (`%`, `BB`, `LP`, `MVP`, `AI`, `vs`), stray `-`/`~` -> space,
 *           whitespace cleanup, and nickname restoration
 */
export function normalizeTextForKoreanTTS(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return '';

  let text = rawText;

  // --------------------------------------------------------------------------
  // Step 0: Preprocess & protect nicknames strictly for TTS (`ttsText` only!)
  //   - Strips `#숫자` guest tags (`ㅇㅇ#5235님` -> `이응이응님`, `유저#1234` -> `유저`)
  //   - Converts jamo-only nicknames (`ㅇㅇ` -> `이응이응`, `ㅋㅋ` -> `키읔키읔`,
  //     `ㄱㄱ` -> `기역기역`, `ㅎㅇ` -> `히읗이응`)
  //   - Falls back symbol-only nicknames (`***님`, `?!님`) to `플레이어`
  //   - Masks processed nicknames with Private Use Area tokens so Steps 1..7
  //     never mangle them (`주성이2 님`, `K-7 님`, `풀하우스왕 님` stay intact)
  // --------------------------------------------------------------------------
  const protectedNicknames: Array<{ token: string; original: string }> = [];
  const maskNickname = (spokenValue: string): string => {
    const idx = protectedNicknames.length;
    const token = `\uE000${String.fromCharCode(0xe100 + idx)}\uE001`;
    protectedNicknames.push({ token, original: spokenValue });
    return token;
  };

  // 0a. `{nickname}{space}님` (supports `#digits`, jamo-only, symbol-only, and regular nicknames)
  text = text.replace(
    /(^|[\s"'‘“(\[])([^\s"'‘“”’()[\],.!?…]{1,28}(?:#\d+)?|[*_~^?!.@$%&+=/-]{1,16}(?:#\d+)?)(\s*님)(?=$|[\s,.!?…"”’'\])]|\uE000|(?:이|가|은|는|을|를|의|도|만|께서|께|과|와|에게|한테|까지|부터|보다|처럼|마저|조차|이나|나|이야|야|으로|로))/g,
    (_fullMatch, leading: string, rawNick: string, nimPart: string) => {
      const cleanedNick = preprocessNicknameForTTS(rawNick);
      return `${leading}${maskNickname(`${cleanedNick}${nimPart}`)}`;
    },
  );

  // 0b. Nicknames with `#digits` tag even when `님` is omitted (e.g. `ㅇㅇ#5235`, `포커왕#1234의`)
  //     Space before `#` (like `Hand #3`) is NOT matched so hand numbers stay intact.
  text = text.replace(
    /(^|[\s"'‘“(\[])([^\s"'‘“”’()[\],.!?…#]+)(#\d+)(이|가|은|는|을|를|의|도|만|과|와|으로|로)?(?=$|[\s,.!?…"”’'\]])/g,
    (
      _fullMatch,
      leading: string,
      rawBase: string,
      _tag: string,
      particle: string | undefined,
    ) => {
      const cleanedNick = preprocessNicknameForTTS(rawBase);
      const finalParticle = particle ? harmonizeKoreanParticle(cleanedNick, particle) : '';
      return `${leading}${maskNickname(`${cleanedNick}${finalParticle}`)}`;
    },
  );

  // 0c. Standalone Hangul Compatibility Jamo tokens (`ㅇㅇ`, `ㅋㅋ`, `ㄱㄱ`, `ㅎㅇ`) without `님`/`#`
  text = text.replace(
    /(?<![가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9])([ㄱ-ㅎㅏ-ㅣ]{1,6})(이|가|은|는|을|를|의|도|만|과|와|으로|로)?(?=$|[\s,.!?…"”’'\]])/g,
    (_fullMatch, rawJamo: string, particle: string | undefined) => {
      const cleanedNick = preprocessNicknameForTTS(rawJamo);
      const finalParticle = particle ? harmonizeKoreanParticle(cleanedNick, particle) : '';
      return maskNickname(`${cleanedNick}${finalParticle}`);
    },
  );

  // --------------------------------------------------------------------------
  // Step 1: Convert card suit symbols (`♠♥♦♣` BEFORE emoji strip, since Unicode
  //   includes `♠♥♦♣` inside `\p{Extended_Pictographic}`!); then strip emojis,
  //   decorative quotes/brackets, markdown; convert numeric `~` ranges to `에서 `;
  //   normalize ellipses (`...`, `…`) and `!!` into natural `, ` pauses.
  // --------------------------------------------------------------------------
  // 1a. Card suit symbols -> spoken Korean (`A♠` -> `스페이드 에이스`, `♦와` -> `다이아몬드와`)
  text = text
    .replace(/[\uFE0E\uFE0F]/g, '')
    .replace(
      /(?<![A-Za-z0-9가-힣])(10|[AKQJT2-9])\s*([♠♥♦♣♤♡♢♧])(으로|로|을|를|이|가|은|는|과|와|에|도|의)?/g,
      (_m, rank: string, suit: string, particle: string | undefined) => {
        const phrase = `${CARD_SUIT_SYMBOL_SPEECH[suit] ?? ''} ${mapCardRankToken(rank)}`.trim();
        if (!particle) return phrase;
        return `${phrase}${harmonizeKoreanParticle(phrase, particle)}`;
      },
    )
    .replace(
      /([♠♥♦♣♤♡♢♧])\s*(10|[AKQJT2-9])(?![0-9A-Za-z])(으로|로|을|를|이|가|은|는|과|와|에|도|의)?/g,
      (_m, suit: string, rank: string, particle: string | undefined) => {
        const phrase = `${CARD_SUIT_SYMBOL_SPEECH[suit] ?? ''} ${mapCardRankToken(rank)}`.trim();
        if (!particle) return phrase;
        return `${phrase}${harmonizeKoreanParticle(phrase, particle)}`;
      },
    )
    .replace(/[♠♥♦♣♤♡♢♧]/g, (suit, offset: number, src: string) => {
      const spoken = CARD_SUIT_SYMBOL_SPEECH[suit] ?? '';
      if (!spoken) return '';
      const before = src.slice(Math.max(0, offset - 8), offset);
      if (
        (spoken === '스페이드' && /스페이드\s*$/.test(before)) ||
        (spoken === '하트' && /하트\s*$/.test(before)) ||
        (spoken === '다이아몬드' && /다이아(?:몬드)?\s*$/.test(before)) ||
        (spoken === '클로버' && /클로버\s*$/.test(before))
      ) {
        return '';
      }
      const prevChar = offset > 0 ? src[offset - 1] : '';
      const nextSlice = src.slice(offset + 1);
      const needsLead = prevChar !== '' && !/[\s"'‘“(\[]/.test(prevChar);
      const hasAttachedParticle = /^(?:으로|로|을|를|이|가|은|는|과|와|에|도|의)(?=$|[\s,.!?…])/.test(nextSlice);
      const needsTrail =
        nextSlice.length > 0 && !hasAttachedParticle && !/^[\s,.!?…"”’'\])]/.test(nextSlice);
      return `${needsLead ? ' ' : ''}${spoken}${needsTrail ? ' ' : ''}`;
    });

  // 1b. Strip remaining emojis, markdown, decorative brackets (`[]`, `()`) and quotes (`""`, `''`, `“”`, `‘’`)
  text = text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/(\w)_(\w)/g, '$1 $2')
    .replace(/[*_#`]+/g, '')
    .replace(/["'“”‘’「」『』]/g, '')
    .replace(/\s*\[\s*([^\[\]]+?)\s*\]\s*/g, ' $1 ')
    .replace(/[\[\]]/g, ' ')
    .replace(/\s*\(\s*([^()]+?)\s*\)\s*/g, ', $1, ')
    .replace(/[()]/g, ' ');

  // Strip leading or standalone 1–2 syllable exclamations (repeat up to 4x for stacked `우와! 헉!`)
  for (let i = 0; i < 4; i += 1) {
    const next = text.replace(SHORT_EXCLAMATION_REGEX, '$1');
    if (next === text) break;
    text = next;
  }

  // 1c. Numeric ranges (`2~3배` -> `2에서 3배`, `30~40%` -> `30에서 40%`) BEFORE stripping stray `~`
  text = text.replace(
    /(?<![0-9])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*~\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?![0-9])/g,
    '$1에서 $2',
  );

  // Remove remaining decorative tildes (`~`) and replace `!!` / `...` / `…` with natural pause `, `
  text = text
    .replace(/~+/g, '')
    .replace(/!{2,}/g, ', ')
    .replace(/\.{2,}|…+/g, ', ');

  // --------------------------------------------------------------------------
  // Step 2: Ratios (`1:1`), pot fractions (`2/3 팟`), blinds (`50/100`), arrows (`→`, `->`)
  // --------------------------------------------------------------------------
  // 2a. Colon matchups/ratios (`1:1` -> `일 대 일`, `2:1` -> `이 대 일`)
  text = text.replace(
    /(?<![0-9])(\d+)\s*:\s*(\d+)(?![0-9])/g,
    (_m, a: string, b: string) => `${numberToKoreanSino(Number(a))} 대 ${numberToKoreanSino(Number(b))}`,
  );

  // 2b. Pot / stack / probability / equity fractions (`2/3 팟` -> `삼 분의 이 팟`)
  text = text.replace(
    /(?<![0-9])(\d+)\s*\/\s*(\d+)(?=\s*(?:팟|스택|확률|지분))/g,
    (_m, numer: string, denom: string) =>
      `${numberToKoreanSino(Number(denom))} 분의 ${numberToKoreanSino(Number(numer))}`,
  );

  // 2c. Blind levels (`5/10`, `50/100`, `200/400` -> `오 대 십`, `오십 대 백`, `이백 대 사백`)
  text = text.replace(
    /(?<![0-9]|\d,)(\d{1,3}(?:,\d{3})+|\d+)\s*\/\s*(\d{1,3}(?:,\d{3})+|\d+)(?![0-9]|,\d)/g,
    (fullMatch, rawA: string, rawB: string, offset: number, src: string) => {
      const a = Number(rawA.replace(/,/g, ''));
      const b = Number(rawB.replace(/,/g, ''));
      const beforeCtx = src.slice(Math.max(0, offset - 12), offset);
      const afterCtx = src.slice(offset + fullMatch.length, offset + fullMatch.length + 12);
      const hasBlindContext = /블라인드/.test(beforeCtx) || /블라인드/.test(afterCtx);
      const isDoubleRatio = a > 0 && b === a * 2;
      const isLargeNumberPair = a >= 15 || b >= 15;
      if (hasBlindContext || isDoubleRatio || isLargeNumberPair) {
        return `${numberToKoreanSino(a)} 대 ${numberToKoreanSino(b)}`;
      }
      return fullMatch;
    },
  );

  // 2d. Arrows (`500칩 → 2,000칩` -> `500칩에서 2,000칩으로`, keeping thousands commas intact & avoiding duplicate `로`/`으로`)
  text = text.replace(
    /([^\s]+)\s*(?:→|->)\s*([^\s]+)/g,
    (fullMatch, rawLeft: string, rawRight: string) => {
      const rightMatch = rawRight.match(/^(.*?)([,.!?…]+)?$/);
      const right = rightMatch?.[1] ?? rawRight;
      const trailingPunct = rightMatch?.[2] ?? '';
      if (!right) return fullMatch;
      if (/(?:으로|로|까지|에|을|를|이|가|은|는)$/.test(right)) {
        return `${rawLeft}에서 ${right}${trailingPunct}`;
      }
      const suffix = harmonizeKoreanParticle(right, '으로');
      return `${rawLeft}에서 ${right}${suffix}${trailingPunct}`;
    },
  );

  // --------------------------------------------------------------------------
  // Step 3: Signed EV, loanword compounds, poker slang spellings, bet shorthands,
  //   pocket pairs & suited/offsuit shorthands
  // --------------------------------------------------------------------------
  // 3a. Signed EV (`+EV`/`-EV`) & loanword hyphen compounds / slang spellings
  text = text
    .replace(/(?<![A-Za-z0-9가-힣])\+\s*EV(?![A-Za-z])/gi, '플러스 이브이')
    .replace(/(?<![A-Za-z0-9가-힣])[-−]\s*EV(?![A-Za-z])/gi, '마이너스 이브이')
    .replace(/(?<![A-Za-z])all[\s-]*in(?![A-Za-z])/gi, '올인')
    .replace(/체크\s*-\s*레이즈/g, '체크 레이즈')
    .replace(/올\s*-\s*인/g, '올인')
    .replace(/헤즈\s*-\s*업/g, '헤즈업')
    .replace(/세미\s*-\s*블러프/g, '세미 블러프')
    .replace(/프리\s*-\s*플랍/g, '프리플랍')
    .replace(/포스트\s*-\s*플랍/g, '포스트플랍')
    .replace(/런\s*-\s*아웃/g, '런아웃')
    .replace(
      /배드빗(?!트)(으로|로|을|를|이|가|은|는|과|와|에|도|의)?/g,
      (_m, particle: string | undefined) =>
        particle ? `배드비트${harmonizeKoreanParticle('배드비트', particle)}` : '배드비트',
    )
    .replace(
      /(?<![가-힣])첵(으로|로|을|를|이|가|은|는|과|와|에|도|의)?(?=$|[\s,.!?…/\-]|(?:하고|하며|해서|만|도|백|레이즈|콜|폴드))/g,
      (_m, particle: string | undefined) =>
        particle ? `체크${harmonizeKoreanParticle('체크', particle)}` : '체크',
    );

  // 3b. Bet shorthands (`3-벳` -> `쓰리벳`, `4-벳` -> `포벳`, `5-벳` -> `파이브벳`, `C-벳`/`c-bet` -> `씨벳`)
  text = text
    .replace(/(?<![0-9A-Za-z])3\s*-?\s*(?:벳|bet)(?![A-Za-z])/gi, '쓰리벳')
    .replace(/(?<![0-9A-Za-z])4\s*-?\s*(?:벳|bet)(?![A-Za-z])/gi, '포벳')
    .replace(/(?<![0-9A-Za-z])5\s*-?\s*(?:벳|bet)(?![A-Za-z])/gi, '파이브벳')
    .replace(/(?<![0-9A-Za-z])c\s*-?\s*(?:벳|bet)(?![A-Za-z])/gi, '씨벳');

  // 3c. Pocket letter pairs (`AA`, `KK`, `QQ`, `JJ`, `TT`) with particle batchim harmony
  text = text.replace(
    /(?<![A-Za-z0-9])(AA|KK|QQ|JJ|TT)(으로|로|을|를|이|가|은|는|과|와|에|도|의)?(?![A-Za-z0-9가-힣])/g,
    (fullMatch, pair: string, particle: string | undefined, offset: number, src: string) => {
      const entry = POCKET_LETTER_MAP[pair];
      if (!entry) return fullMatch;
      const afterSlice = src.slice(offset + fullMatch.length);
      const spoken = !particle && /^\s*(?:포켓|페어)/.test(afterSlice)
        ? entry.doubleName
        : entry.pocketName;
      if (!particle) return spoken;
      return `${spoken}${harmonizeKoreanParticle(spoken, particle)}`;
    },
  );

  // 3d. Numeric pocket pairs (`22`..`99` before `포켓`/`페어` or with hand particles like `88로 올인`, `99을 들고`)
  text = text.replace(
    /(?<![0-9]|\d,)(22|33|44|55|66|77|88|99)(으로|로|을|를|이|가|은|는|과|와)?(?![0-9가-힣]|,\d)/g,
    (fullMatch, pair: string, particle: string | undefined, offset: number, src: string) => {
      const afterSlice = src.slice(offset + fullMatch.length);
      const digitKor = NUMERIC_CARD_RANK_SPEECH[pair[0]];
      if (!digitKor) return fullMatch;

      if (!particle && /^\s*(?:포켓|페어|패|카드|조합)/.test(afterSlice)) {
        return `${digitKor} ${digitKor}`;
      }
      if (particle) {
        const spoken = `${digitKor} ${digitKor}`;
        const harmonized = harmonizeKoreanParticle(spoken, particle);
        return `${spoken}${harmonized}`;
      }
      return fullMatch;
    },
  );

  // 3e. Suited / Offsuit shorthands (`72o`, `72s`, `AKs`, `AKo`, `T9s`, `J8o`)
  text = text.replace(
    /(?<![A-Za-z0-9])(10|[AKQJT2-9])(10|[AKQJT2-9])([soSO])(으로|로|을|를|이|가|은|는|과|와|에|도|의)?(?![A-Za-z0-9가-힣])/g,
    (_m, r1Raw: string, r2Raw: string, suitFlag: string, particle: string | undefined) => {
      const r1 = mapCardRankToken(r1Raw);
      const r2 = mapCardRankToken(r2Raw);
      const suffix = suitFlag.toLowerCase() === 's' ? '수딧' : '오프수딧';
      const spoken = `${r1} ${r2} ${suffix}`;
      if (!particle) return spoken;
      return `${spoken}${harmonizeKoreanParticle(spoken, particle)}`;
    },
  );

  // --------------------------------------------------------------------------
  // Step 4: 2..5-card hyphen sequences (`A-K`, `10-9`, `10-9패로`, `10-9-4`, `K-7-2`, `8-4`, `잭-8`, `에이스-10`)
  //   - Space-only between cards (ZERO commas between cards!)
  //   - Inserts clean space before attached Korean card nouns (`10-9패로` -> `텐 나인 패로`)
  //   - `10`/`T` -> `텐`, `9` -> `나인`, `A-K` -> `에이스 킹`, etc.
  //   - 2-card numeric + bare particle -> append ` 패` ONLY when preceding/following word is NOT `패`/`카드`/`조합`
  //   - Harmonize particle batchim (`8-3으로` -> `에잇 쓰리 패로`, `10-9을` -> `텐 나인 패를`)
  //   - Insert breathing comma AFTER clause-breaking bare particle (never before sentence end)
  // --------------------------------------------------------------------------
  const cardSequenceRegex =
    /(?<![A-Za-z0-9가-힣])((?:에이스|킹|퀸|잭|텐|10|[AKQJT]|[2-9])(?:\s*[-–—/]\s*(?:에이스|킹|퀸|잭|텐|10|[AKQJT]|[2-9])){1,4})(패|카드|조합|핸드|보드)?(으로|로|을|를|이|가|은|는|과|와|에|도|의)?(는|도|만|서)?(?![A-Za-z0-9가-힣])/g;

  text = text.replace(
    cardSequenceRegex,
    (
      fullMatch,
      rawSeq: string,
      attachedNoun: string | undefined,
      particle: string | undefined,
      extraSuffix: string | undefined,
      offset: number,
      src: string,
    ) => {
      const tokens = rawSeq.split(/\s*[-–—/]\s*/).filter(Boolean);
      const beforeSlice = src.slice(0, offset);
      const afterSlice = src.slice(offset + fullMatch.length);

      // Guard: numeric quantity range like `2-3 명` should not be treated as hole cards
      // (strictly require unit end boundary so `7-2 배짱` is NOT misread as `7-2 배`)
      const allNumeric = tokens.every(isNumericCardRank);
      if (
        tokens.length === 2 &&
        allNumeric &&
        !attachedNoun &&
        !particle &&
        /^\s*(?:명|장|판|개|배|번째|회|초|분|시간|일|위|칩|핸드|원|달러|퍼센트|%)(?=$|[\s,.!?…])/.test(
          afterSlice,
        )
      ) {
        return fullMatch;
      }

      const spokenCards = tokens.map(mapCardRankToken).join(' ');

      if (attachedNoun) {
        const phrase = `${spokenCards} ${attachedNoun}`;
        if (!particle) return phrase;
        const harmonized = harmonizeKoreanParticle(phrase, particle);
        return `${phrase}${harmonized}${extraSuffix ?? ''}`;
      }

      if (!particle) {
        return spokenCards;
      }

      const hasPrecedingCardNoun = /(?:패|카드|조합)\s*$/.test(beforeSlice);
      const hasFollowingCardNoun = /^\s*(?:패|카드|조합)/.test(afterSlice);

      let phrase = spokenCards;
      if (tokens.length === 2 && allNumeric && !hasPrecedingCardNoun && !hasFollowingCardNoun) {
        phrase = `${spokenCards} 패`;
      }

      const harmonizedParticle = harmonizeKoreanParticle(phrase, particle);
      const combined = `${phrase}${harmonizedParticle}${extraSuffix ?? ''}`;

      // Add breathing comma AFTER clause-breaking particle ONLY when clause continues after space
      const clauseContinues = /^\s+\S/.test(afterSlice) && !/^\s*[,!?.…]/.test(afterSlice);
      if (clauseContinues && CLAUSE_BREAK_PARTICLES.has(particle)) {
        return `${combined},`;
      }

      return combined;
    },
  );

  // --------------------------------------------------------------------------
  // Step 5: Standalone card-context `10` -> `텐` & Korean card-rank batchim-drop fixes
  //   (`에잇` -> `에이트`, `식스` -> `씩쓰`, `스리` -> `쓰리`)
  // --------------------------------------------------------------------------
  text = text.replace(
    /(?<![0-9]|\d,)10(?![0-9]|,\d)/g,
    (fullMatch, offset: number, src: string) => {
      const beforeSlice = src.slice(Math.max(0, offset - 12), offset);
      const afterSlice = src.slice(offset + fullMatch.length);
      if (
        STANDALONE_TEN_CARD_AFTER.test(afterSlice) ||
        /(?:스페이드|하트|다이아|다이아몬드|클로버)\s+$/.test(beforeSlice) ||
        /(?:에이스|킹|퀸|잭|텐|[2-9])(?:와|과)\s+$/.test(beforeSlice)
      ) {
        return '텐';
      }
      return fullMatch;
    },
  );

  // 5b. Batchim-drop prevention for Korean card ranks written directly in script
  text = text
    .replace(
      /(?<![가-힣])에잇(으로|로|을|를|이|가|은|는|과|와|에|도|의)?(?=$|[\s,.!?…]|(?:포켓|페어|하이|원페어|투페어|트리플|트립스|포카드|풀하우스|키커|패|카드|보드|조합|수딧|오프수딧))/g,
      (_m, particle: string | undefined) => {
        if (!particle) return '에이트';
        return `에이트${harmonizeKoreanParticle('에이트', particle)}`;
      },
    )
    .replace(
      /(?<![가-힣])식스(?=$|[\s,.!?…]|(?:포켓|페어|하이|원페어|투페어|트리플|트립스|포카드|풀하우스|키커|패|카드|보드|조합|수딧|오프수딧|으로|로|을|를|이|가|은|는|과|와|에|도|의))/g,
      '씩쓰',
    )
    .replace(
      /(?<![가-힣])스리(?=$|[\s,.!?…]|(?:벳|포켓|페어|하이|원페어|투페어|트리플|트립스|포카드|풀하우스|키커|패|카드|보드|조합|수딧|오프수딧|으로|로|을|를|이|가|은|는|과|와|에|도|의))/g,
      '쓰리',
    );

  // --------------------------------------------------------------------------
  // Step 6: Decimals (`2.5배` -> `이점오배`, `78.4%` -> `칠십팔점사 퍼센트`) ->
  //   Native counters 1..10 attached to unit (`아웃 4개` -> `아웃 네개`, `2장` -> `두장`) ->
  //   Sino-Korean integers attached to `개/장/명/번/배/판` (`2302개` -> `이천삼백이개`)
  // --------------------------------------------------------------------------
  // 6a. Decimal numbers (`2.5배` -> `이점오배`, `78.4%` -> `칠십팔점사 퍼센트`, `1.8` -> `일점팔`)
  text = text.replace(
    /(?<![0-9]|\d,)(\d{1,3}(?:,\d{3})+|\d+)\.(\d+)(?![0-9])([xX])?/g,
    (fullMatch, rawInt: string, rawFrac: string, multX: string | undefined, offset: number, src: string) => {
      const intNum = Number(rawInt.replace(/,/g, ''));
      const intKor = numberToKoreanSino(intNum);
      const fracKor = rawFrac
        .split('')
        .map((ch) => SINO_DIGITS[Number(ch)] ?? ch)
        .join('');
      const base = `${intKor}점${fracKor}`;
      if (multX) {
        return `${base}배`;
      }
      const afterSlice = src.slice(offset + fullMatch.length);
      // Attach tightly to short Korean counter units (`2.5배` -> `이점오배`)
      if (/^(?:배|개|장|명|번|판)/.test(afterSlice)) {
        return base;
      }
      if (/^%/.test(afterSlice)) {
        return `${base} `;
      }
      return base;
    },
  );

  // 6b. `3x` / `12x` multipliers (1..10 native attached, 11+ Sino attached)
  text = text.replace(
    /(?<![0-9]|\d,)(\d+)\s*[xX](?![A-Za-z0-9])/g,
    (_m, rawN: string) => {
      const n = Number(rawN);
      if (n >= 1 && n <= 10 && NATIVE_DETERMINERS_1_TO_10[n]) {
        return `${NATIVE_DETERMINERS_1_TO_10[n]}배`;
      }
      return `${numberToKoreanSino(n)}배`;
    },
  );

  // 6c. `1번째`..`19번째` (leading-digit boundary guard prevents `12번째` -> `일두 번째`)
  text = text.replace(
    /(?<![0-9]|\d,)(1[0-9]|[1-9])\s*번째/g,
    (_m, rawN: string) => {
      const n = Number(rawN);
      const prefix = n === 1 ? '첫' : NATIVE_ORDINAL_DETERMINERS_1_TO_19[n];
      return `${prefix} 번째`;
    },
  );

  // 6d. Small native counters 1..10 attached cleanly to unit (`개·장·명·배·판`)
  //     Prevents `아웃 4개` -> `사개` and eliminates pause between number & counter.
  text = text.replace(
    /(?<![0-9]|\d,)(10|[1-9])\s*(명|장|판|개|배)(?=$|[\s,.!?…]|(?:이|가|은|는|을|를|의|에|에서|으로|로|와|과|도|만|까지|부터|이나|나|씩|째|중|다))/g,
    (_m, rawN: string, unit: string) => {
      const n = Number(rawN);
      return `${NATIVE_DETERMINERS_1_TO_10[n]}${unit}`;
    },
  );

  // 6e. `1번`..`10번`: order number (`3번 핸드` -> Sino `삼번 핸드`) vs count (`2번` -> Native `두번`)
  text = text.replace(
    /(?<![0-9]|\d,)(10|[1-9])\s*번(?!째)/g,
    (fullMatch, rawN: string, offset: number, src: string) => {
      const afterSlice = src.slice(offset + fullMatch.length);
      if (ORDER_NUMBER_NOUN_LOOKAHEAD.test(afterSlice)) {
        return `${numberToKoreanSino(Number(rawN))}번`;
      }
      if (
        /^[가-힣]/.test(afterSlice) &&
        !/^(?:만|더|씩|이나|정도|연속|만에|이상|이하|넘게|밖에|도|은|는|이|가|을|를)/.test(afterSlice)
      ) {
        return fullMatch;
      }
      const n = Number(rawN);
      return `${NATIVE_DETERMINERS_1_TO_10[n]}번`;
    },
  );

  // 6f-1. Larger numbers (11+, or 0, including comma-formatted `1,500개`, `2302개`, `12배`)
  //       before `개·장·명·번·배·판` -> Sino-Korean ATTACHED directly to unit (zero pause!)
  text = text.replace(
    /(?<![0-9]|\d,)(\d{1,3}(?:,\d{3})+|\d+)\s*(개|장|명|번|배|판)(?=$|[\s,.!?…]|(?:이|가|은|는|을|를|의|에|에서|으로|로|와|과|도|만|까지|부터|이나|나|씩|째|중|다|핸드))/g,
    (_m, rawNum: string, unit: string) => {
      const n = Number(rawNum.replace(/,/g, ''));
      return `${numberToKoreanSino(n)}${unit}`;
    },
  );

  // 6f-2. All remaining integers (including comma-formatted `2,040`, `2,735`, `120,000`)
  text = text.replace(
    /(?<![0-9]|\d,)(\d{1,3}(?:,\d{3})+|\d+)(?![0-9]|,\d)/g,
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
  // Step 7: Poker abbreviations (word-boundary safe), compound hand-rank spacing,
  //   slash -> `, `, stray hyphen -> space, Korean phonology exception dictionary,
  //   batchim safety net, whitespace polish, Step 0 nickname restore, short-sentence merge
  // --------------------------------------------------------------------------
  text = text
    .replace(/\s*%/g, ' 퍼센트')
    .replace(/(?<![A-Za-z])BB(?![A-Za-z])/gi, ' 비비')
    .replace(/(?<![A-Za-z])SB(?![A-Za-z])/gi, ' 에스비')
    .replace(/(?<![A-Za-z])UTG(?![A-Za-z])/gi, ' 유티지')
    .replace(/(?<![A-Za-z])CO(?![A-Za-z])/gi, ' 컷오프')
    .replace(/(?<![A-Za-z])BTN(?![A-Za-z])/gi, ' 버튼')
    .replace(/(?<![A-Za-z])HJ(?![A-Za-z])/gi, ' 하이잭')
    .replace(/(?<![A-Za-z])EV(?![A-Za-z])/gi, ' 이브이')
    .replace(/(?<![A-Za-z])GTO(?![A-Za-z])/gi, ' 지티오')
    .replace(/(?<![A-Za-z])LP(?![A-Za-z])/gi, ' 엘피')
    .replace(/(?<![A-Za-z])MVP(?![A-Za-z])/gi, ' 엠브이피')
    .replace(/(?<![A-Za-z])AI(?![A-Za-z])/gi, ' 에이아이')
    .replace(/(?<![A-Za-z])pot(?![A-Za-z])/gi, ' 팟')
    .replace(/(?<![A-Za-z])vs(?![A-Za-z])/gi, ' 대 ')
    // Compound Korean hand-rank articulation spacing (strictly outside masked Step 0 nicknames)
    .replace(/(?<![가-힣])로열\s*스트레이트\s*플러시/g, '로열 스트레이트 플러시')
    .replace(/(?<![가-힣])로열\s*플러시/g, '로열 플러시')
    .replace(/(?<![가-힣])스트레이트\s*플러시/g, '스트레이트 플러시')
    .replace(/(?<![가-힣])풀\s*하우스/g, '풀 하우스')
    .replace(/(?<![가-힣])포\s*카드/g, '포 카드')
    // Remaining slashes (`체크/콜`) -> natural breathing comma `, `; stray dashes -> space
    .replace(/\s*\/\s*/g, ', ')
    .replace(/\s*[-–—−]\s*/g, ' ');

  // Apply Korean phonology / diphthong / tensification exception dictionary (TTS-only!)
  for (const [pattern, replacement] of KOREAN_TTS_PHONOLOGY_FIXES) {
    text = text.replace(pattern, replacement);
  }

  // Apply batchim particle safety net (fixes both Korean `베팅로` and newly converted `All-in로`/`Pot로`/`BTN로`/`하이잭로`)
  text = fixPokerBatchimParticles(text).replace(
    /(하이잭|포벳|파이브벳)로(?=$|[\s,.!?…"'”’)])(?!\s*님)/g,
    '$1으로',
  );

  // Polish spacing & punctuation
  text = text
    .replace(/·\s+/g, '·')
    .replace(/,\s*,+/g, ', ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*([.!?…])/g, '$1')
    .replace(/^[\s,]+/, '')
    .replace(/[\s,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Restore protected nicknames verbatim at the very end
  for (const entry of protectedNicknames) {
    text = text.replace(entry.token, entry.original);
  }

  // Softly merge ultra-short (<10 char) internal sentences into adjacent sentences
  // so Chirp 3 HD never elongates a tiny isolated interjection or fragment
  text = mergeShortInternalSentences(text, 10);

  return text;
}

/** Canonical alias for the unified Korean TTS pronunciation normalizer. */
export const normalizeTextForTTS = normalizeTextForKoreanTTS;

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

  // Never let a short (<10 char) title stand as an isolated sentence before Chirp 3 HD
  if (title.length < 10) {
    const cleanTitle = title.replace(/[.!?…]+$/, '').trim();
    return cleanTitle ? `${cleanTitle}, ${body}` : body;
  }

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
  const requesterUserId = options.requesterUserId?.trim() || undefined;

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

      if (requesterUserId) {
        query = query.eq('user_id', requesterUserId);
      }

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

        const textHash = hashGodEyeText(script);
        const objectPath = requesterUserId
          ? `${roomId}/${requesterUserId}/${highlightId}_${textHash}.mp3`
          : `${roomId}/${highlightId}_${textHash}.mp3`;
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
