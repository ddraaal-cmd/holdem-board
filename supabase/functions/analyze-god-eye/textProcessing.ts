// ============================================================================
// Pure God's Eye Text Processing Utilities (Deno + Node/Vitest compatible)
//   - Separates `displayText` (UI) vs `ttsText` (TTS input) cleanly
//   - Deterministic 64-bit FNV-1a text hashing for collision-free TTS cache keys
//   - Korean batchim particle safety net (`베팅로` -> `베팅으로`)
//   - Nickname TTS preprocessing (`#digits` tag removal, jamo->spoken, symbol fallback)
// ============================================================================

const SINO_DIGITS = ['영', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'] as const;

/**
 * Full Hangul Compatibility Jamo (U+3131..U+3163) spoken Korean mapping so
 * consonant/vowel-only nicknames (`ㅇㅇ`, `ㅋㅋ`, `ㄱㄱ`, `ㅎㅇ`) are pronounced
 * naturally by Google Chirp 3 HD instead of being slurred into random words.
 */
const HANGUL_JAMO_SPEECH: Readonly<Record<string, string>> = {
  // Single & double consonants
  ㄱ: '기역',
  ㄲ: '쌍기역',
  ㄳ: '기역시옷',
  ㄴ: '니은',
  ㄵ: '니은지읒',
  ㄶ: '니은히읗',
  ㄷ: '디귿',
  ㄸ: '쌍디귿',
  ㄹ: '리을',
  ㄺ: '리을기역',
  ㄻ: '리을미음',
  ㄼ: '리을비읍',
  ㄽ: '리을시옷',
  ㄾ: '리을티읕',
  ㄿ: '리을피읖',
  ㅀ: '리을히읗',
  ㅁ: '미음',
  ㅂ: '비읍',
  ㅃ: '쌍비읍',
  ㅄ: '비읍시옷',
  ㅅ: '시옷',
  ㅆ: '쌍시옷',
  ㅇ: '이응',
  ㅈ: '지읒',
  ㅉ: '쌍지읒',
  ㅊ: '치읓',
  ㅋ: '키읔',
  ㅌ: '티읕',
  ㅍ: '피읖',
  ㅎ: '히읗',
  // Vowels
  ㅏ: '아',
  ㅐ: '애',
  ㅑ: '야',
  ㅒ: '얘',
  ㅓ: '어',
  ㅔ: '에',
  ㅕ: '여',
  ㅖ: '예',
  ㅗ: '오',
  ㅘ: '와',
  ㅙ: '왜',
  ㅚ: '외',
  ㅛ: '요',
  ㅜ: '우',
  ㅝ: '워',
  ㅞ: '웨',
  ㅟ: '위',
  ㅠ: '유',
  ㅡ: '으',
  ㅢ: '의',
  ㅣ: '이',
};

/**
 * Major poker terms ending in a non-`ㄹ` final consonant (받침) where Korean grammar
 * strictly requires `으로` instead of `로`.
 * Matches ONLY at word end (followed by whitespace, end-of-string, or punctuation)
 * and NEVER modifies words like `베팅로직`, `액션로그`, `프로`, `솔로`, or `{nick} 님`.
 */
const POKER_BATCHIM_RO_REGEX =
  /(베팅|올인|턴|프리플랍|플랍|팟|칩|스택|블러핑|쇼다운|액션|포지션|포켓|버튼|판돈|압박|쓰리벳|씨벳|언더더건)로(?=$|[\s,.!?…"'”’)])(?!\s*님)/g;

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
    if (i === 1 && chunk === 1 && chunks.length === 2) {
      parts.push('만');
    } else {
      parts.push(`${chunk4ToKoreanSino(chunk)}${unit}`);
    }
  }

  return parts.join(' ');
}

/**
 * Inspects the final Hangul syllable of `phrase` to classify Korean final consonant (받침):
 *   - `'none'`: vowel ending (no batchim)
 *   - `'rieul'`: ends with `ㄹ` batchim (uses `로` instead of `으로`, but `을/이/은/과`)
 *   - `'consonant'`: other consonant batchim (uses `으로/을/이/은/과`)
 */
export function getKoreanBatchimType(phrase: string): 'none' | 'rieul' | 'consonant' {
  const trimmed = phrase.trim();
  if (!trimmed) return 'none';

  const trailingDigits = trimmed.match(/(\d{1,3}(?:,\d{3})*|\d+)$/);
  const effectiveText = trailingDigits
    ? numberToKoreanSino(Number(trailingDigits[1].replace(/,/g, '')))
    : trimmed;

  for (let i = effectiveText.length - 1; i >= 0; i -= 1) {
    const code = effectiveText.charCodeAt(i);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const jong = (code - 0xac00) % 28;
      if (jong === 0) return 'none';
      if (jong === 8) return 'rieul';
      return 'consonant';
    }
  }
  return 'none';
}

/**
 * Automatically adjusts a Korean particle (`으로/로`, `을/를`, `이/가`, `은/는`, `과/와`)
 * to match the final syllable's batchim of `precedingSpokenPhrase`.
 */
export function harmonizeKoreanParticle(precedingSpokenPhrase: string, particle: string): string {
  const batchim = getKoreanBatchimType(precedingSpokenPhrase);
  switch (particle) {
    case '으로':
    case '로':
      return batchim === 'consonant' ? '으로' : '로';
    case '을':
    case '를':
      return batchim === 'none' ? '를' : '을';
    case '이':
    case '가':
      return batchim === 'none' ? '가' : '이';
    case '은':
    case '는':
      return batchim === 'none' ? '는' : '은';
    case '과':
    case '와':
      return batchim === 'none' ? '와' : '과';
    default:
      return particle;
  }
}

/**
 * Post-processing safety net applied to BOTH `displayText` and `ttsText`:
 * corrects `로` -> `으로` immediately after non-`ㄹ` batchim poker terms
 * (e.g. `간을 보는 베팅로` -> `간을 보는 베팅으로`, `올인로` -> `올인으로`).
 */
export function fixPokerBatchimParticles(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text.replace(POKER_BATCHIM_RO_REGEX, '$1으로');
}

/**
 * Prepares commentary text for UI display (`displayText`):
 * - Applies Korean batchim particle safety net (`베팅로` -> `베팅으로`).
 * - STRICTLY preserves original player nicknames (`ㅇㅇ#5235`, etc.) untouched!
 */
export function formatGodEyeDisplayText(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return '';
  return fixPokerBatchimParticles(rawText);
}

/**
 * Preprocesses a nickname STRICTLY for TTS speech synthesis (`ttsText` only;
 * UI `displayText` must NEVER use this):
 * 1) Strips trailing `#숫자` tags (`ㅇㅇ#5235` -> `ㅇㅇ`, `유저#1234` -> `유저`)
 * 2) Converts jamo-only nicknames (`ㅇㅇ` -> `이응이응`, `ㅋㅋ` -> `키읔키읔`,
 *    `ㄱㄱ` -> `기역기역`, `ㅎㅇ` -> `히읗이응`)
 * 3) Falls back symbol-only or empty nicknames (`***`, `?!`, `#5235`) to `플레이어`
 */
export function preprocessNicknameForTTS(rawNickname: string): string {
  if (!rawNickname || typeof rawNickname !== 'string') return '플레이어';

  const withoutTag = rawNickname.replace(/#\d+/g, '').trim();
  if (!withoutTag) return '플레이어';

  if (/^[ㄱ-ㅎㅏ-ㅣ]+$/.test(withoutTag)) {
    const chars = Array.from(withoutTag);
    if (chars.length <= 6) {
      const spoken = chars.map((ch) => HANGUL_JAMO_SPEECH[ch] ?? '').join('');
      if (spoken) return spoken;
    }
    return '플레이어';
  }

  // Symbol-only nicknames (no Hangul syllable, no jamo, no ASCII alphanumeric) -> fallback
  if (!/[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9]/.test(withoutTag)) {
    return '플레이어';
  }

  // Mixed symbols + jamo only (e.g. `_ㅇㅇ_`, `.ㅋㅋ.`) -> convert jamo portion cleanly
  const coreChars = withoutTag.replace(/[^가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9]/g, '');
  if (coreChars && /^[ㄱ-ㅎㅏ-ㅣ]+$/.test(coreChars)) {
    const chars = Array.from(coreChars);
    if (chars.length <= 6) {
      const spoken = chars.map((ch) => HANGUL_JAMO_SPEECH[ch] ?? '').join('');
      if (spoken) return spoken;
    }
    return '플레이어';
  }

  return withoutTag;
}

/**
 * Deterministic 64-bit (dual 32-bit FNV-1a) hex hash of a normalized text string.
 * Identical across Deno Edge Runtime, Node/Vitest, and Web browsers with zero deps.
 */
export function hashGodEyeText(text: string): string {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}
