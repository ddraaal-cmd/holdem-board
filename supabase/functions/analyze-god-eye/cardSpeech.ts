import type { TablePos } from '../_shared/matchHandLog.ts';

const RANK_ORDER: Record<string, number> = {
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  T: 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

const RANK_SPEECH: Record<string, string> = {
  A: '에이스',
  K: '킹',
  Q: '퀸',
  J: '잭',
  T: '10',
  '10': '10',
  '9': '9',
  '8': '8',
  '7': '7',
  '6': '6',
  '5': '5',
  '4': '4',
  '3': '3',
  '2': '2',
};

const POCKET_PAIR_SPEECH: Record<string, string> = {
  A: '에이스 포켓',
  K: '킹 포켓',
  Q: '퀸 포켓',
  J: '잭 포켓',
  T: '텐 포켓',
  '9': '9 포켓',
  '8': '8 포켓',
  '7': '7 포켓',
  '6': '6 포켓',
  '5': '5 포켓',
  '4': '4 포켓',
  '3': '3 포켓',
  '2': '2 포켓',
};

const SUIT_SPEECH: Record<string, string> = {
  s: '스페이드',
  h: '하트',
  d: '다이아',
  c: '클로버',
};

export function formatRankKoreanSpeech(rank: string): string {
  const key = (rank ?? '').trim().toUpperCase();
  return RANK_SPEECH[key] ?? key;
}

/**
 * Converts a single raw card code (`"As"`, `"Th"`, `"7d"`) into Korean narration
 * (`"스페이드 에이스"`, `"하트 10"`, `"다이아 7"`).
 */
export function formatSingleCardKoreanSpeech(card: string): string {
  if (!card || card.length !== 2) return card;
  const r = formatRankKoreanSpeech(card[0]);
  const s = SUIT_SPEECH[card[1]];
  return s ? `${s} ${r}` : r;
}

/**
 * Converts a 2-card holding into natural Korean variety-show caster speech:
 * - Pocket pairs: `AA` -> `'에이스 포켓'`, `KK` -> `'킹 포켓'`, `TT` -> `'텐 포켓'`, `99` -> `'9 포켓'`
 * - Offsuit 7-2: `'최악의 패 7-2'`
 * - Suited non-pair: `'같은 무늬 에이스-킹'`
 * - Offsuit non-pair: `'에이스-킹'`
 * Order-invariant (`['Kd','As']` === `['As','Kd']`).
 */
export function formatHoleCardsKoreanSpeech(cards: readonly string[]): string {
  if (!Array.isArray(cards) || cards.length !== 2) {
    return '숨겨진 패';
  }
  const c1 = cards[0];
  const c2 = cards[1];
  if (!c1 || !c2 || c1.length !== 2 || c2.length !== 2) {
    return '숨겨진 패';
  }

  const r1 = c1[0].toUpperCase();
  const r2 = c2[0].toUpperCase();
  const s1 = c1[1].toLowerCase();
  const s2 = c2[1].toLowerCase();
  const v1 = RANK_ORDER[r1] ?? 0;
  const v2 = RANK_ORDER[r2] ?? 0;

  if (v1 === 0 || v2 === 0) return '숨겨진 패';

  // Pocket pair
  if (r1 === r2) {
    return POCKET_PAIR_SPEECH[r1] ?? `${formatRankKoreanSpeech(r1)} 포켓`;
  }

  const hiRank = v1 >= v2 ? r1 : r2;
  const loRank = v1 >= v2 ? r2 : r1;
  const isSuited = s1 === s2;

  // Classic worst hand offsuit 7-2
  if (hiRank === '7' && loRank === '2' && !isSuited) {
    return '최악의 패 7-2';
  }

  const hiLabel = formatRankKoreanSpeech(hiRank);
  const loLabel = formatRankKoreanSpeech(loRank);

  return isSuited ? `같은 무늬 ${hiLabel}-${loLabel}` : `${hiLabel}-${loLabel}`;
}

/**
 * Converts engine hand names like `"원페어 (A)"`, `"투페어 (A, 9)"`, `"스트레이트 (J 하이)"`
 * into spoken Korean without parentheses or raw single-letter rank codes.
 */
export function formatHandNameKoreanSpeech(rawHandName: string | null | undefined): string {
  if (!rawHandName) return '';
  const trimmed = rawHandName.trim();
  if (!trimmed) return '';

  // Two pair: "투페어 (A, 9)" -> "에이스와 9 투페어"
  const twoPairMatch = trimmed.match(/^투페어\s*\(\s*([A-Za-z0-9]+)\s*,\s*([A-Za-z0-9]+)\s*\)$/);
  if (twoPairMatch) {
    return `${formatRankKoreanSpeech(twoPairMatch[1])}와 ${formatRankKoreanSpeech(twoPairMatch[2])} 투페어`;
  }

  // Full house: "풀하우스 (K, 5)" -> "킹 풀하우스"
  const fhMatch = trimmed.match(/^풀하우스\s*\(\s*([A-Za-z0-9]+)\s*,\s*([A-Za-z0-9]+)\s*\)$/);
  if (fhMatch) {
    return `${formatRankKoreanSpeech(fhMatch[1])} 풀하우스`;
  }

  // High-card / Straight / Flush: "스트레이트 (A 하이)" -> "에이스 하이 스트레이트"
  const highMatch = trimmed.match(/^(스트레이트|플러시|스트레이트 플러시)\s*\(\s*([A-Za-z0-9]+)\s*하이\s*\)$/);
  if (highMatch) {
    return `${formatRankKoreanSpeech(highMatch[2])} 하이 ${highMatch[1]}`;
  }

  // Single-rank categories: "원페어 (A)", "트리플 (K)", "포카드 (Q)", "하이카드 (A)"
  const singleMatch = trimmed.match(/^(원페어|트리플|포카드|하이카드)\s*\(\s*([A-Za-z0-9]+)\s*\)$/);
  if (singleMatch) {
    return `${formatRankKoreanSpeech(singleMatch[2])} ${singleMatch[1]}`;
  }

  // Fallback: remove any parentheses cleanly
  return trimmed.replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Converts table position codes into beginner-friendly Korean narration (NO UTG/BTN/SB/BB!).
 */
export function formatTablePosKoreanSpeech(pos: TablePos | string | null | undefined): string {
  switch (pos) {
    case 'BTN':
      return '가장 유리한 마지막 차례';
    case 'SB':
      return '작은 기본 판돈 자리';
    case 'BB':
      return '기본 판돈을 낸 자리';
    case 'UTG':
      return '맨 앞자리';
    case 'MP':
      return '중간 자리';
    case 'CO':
      return '마지막 바로 앞자리';
    default:
      return '테이블 자리';
  }
}

/**
 * Converts raw pot ratio percentages into vivid spoken bet-size phrasing (NO decimals or `%`).
 */
export function formatBetSizeKoreanSpeech(potRatioPct: number, isAllIn: boolean): string {
  if (isAllIn) return '남은 칩을 전부 건 올인';
  if (potRatioPct >= 110) return '판돈보다 훨씬 큰 승부수';
  if (potRatioPct >= 80) return '판돈만큼 묵직한 베팅';
  if (potRatioPct >= 50) return '판돈의 절반 넘게';
  if (potRatioPct >= 25) return '만만치 않은 압박 베팅';
  return '간을 보는 베팅';
}
