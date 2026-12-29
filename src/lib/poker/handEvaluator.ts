import {
  type CardCode,
  type EvaluatedHand,
  type HandRank,
  type ParsedCard,
  SUIT_ORDER,
  VALUE_TO_LABEL,
  parseAndValidateCards,
} from './types';

const SCORE_BASE = 15;
const SCORE_SLOTS = 6; // [rank, c1, c2, c3, c4, c5]

function rankLabel(rankValue: number): string {
  return VALUE_TO_LABEL[rankValue] ?? String(rankValue);
}

/**
 * Encodes a tiebreaker array (each digit 0..14, length <= 6) into a single
 * strictly order-preserving integer using base-15 positional packing.
 */
export function encodeTiebreaker(tiebreaker: readonly number[]): number {
  let score = 0;
  for (let i = 0; i < SCORE_SLOTS; i++) {
    const digit = i < tiebreaker.length ? tiebreaker[i] : 0;
    score = score * SCORE_BASE + digit;
  }
  return score;
}

/**
 * Compares two evaluated hands.
 * Returns `1` if `a` wins, `-1` if `b` wins, `0` on an exact tie (split pot).
 */
export function compareHands(a: EvaluatedHand, b: EvaluatedHand): -1 | 0 | 1 {
  const maxLen = Math.max(a.tiebreaker.length, b.tiebreaker.length);
  for (let i = 0; i < maxLen; i++) {
    const va = a.tiebreaker[i] ?? 0;
    const vb = b.tiebreaker[i] ?? 0;
    if (va !== vb) {
      return va > vb ? 1 : -1;
    }
  }
  return 0;
}

function compareCardsDesc(a: ParsedCard, b: ParsedCard): number {
  if (a.rank !== b.rank) return b.rank - a.rank;
  return SUIT_ORDER[b.suit] - SUIT_ORDER[a.suit];
}

function evaluateFiveParsedCards(fiveCards: readonly ParsedCard[]): EvaluatedHand {
  const sorted = [...fiveCards].sort(compareCardsDesc);

  const isFlush = sorted.every((c) => c.suit === sorted[0].suit);

  // Group cards by rank
  const byRank = new Map<number, ParsedCard[]>();
  for (const card of sorted) {
    const list = byRank.get(card.rank);
    if (list) {
      list.push(card);
    } else {
      byRank.set(card.rank, [card]);
    }
  }

  // Sort groups by count DESC, then rank DESC
  const groups = Array.from(byRank.values()).sort((ga, gb) => {
    if (ga.length !== gb.length) return gb.length - ga.length;
    return gb[0].rank - ga[0].rank;
  });

  // Straight detection (all 5 ranks must be distinct)
  let straightHigh: number | null = null;
  let straightOrdered: ParsedCard[] | null = null;

  if (groups.length === 5) {
    const r0 = sorted[0].rank;
    const r1 = sorted[1].rank;
    const r2 = sorted[2].rank;
    const r3 = sorted[3].rank;
    const r4 = sorted[4].rank;

    if (r0 - r4 === 4) {
      straightHigh = r0;
      straightOrdered = sorted;
    } else if (r0 === 14 && r1 === 5 && r2 === 4 && r3 === 3 && r4 === 2) {
      // Wheel (A-2-3-4-5): high card is strictly 5, ordered 5-4-3-2-A
      straightHigh = 5;
      straightOrdered = [sorted[1], sorted[2], sorted[3], sorted[4], sorted[0]];
    }
  }

  let rank: HandRank;
  let name: string;
  let tiebreaker: number[];
  let bestCards: ParsedCard[];

  if (isFlush && straightHigh === 14 && straightOrdered) {
    rank = 9;
    name = '로얄 스트레이트 플러시';
    tiebreaker = [9, 14];
    bestCards = straightOrdered;
  } else if (isFlush && straightHigh !== null && straightOrdered) {
    rank = 8;
    name = `스트레이트 플러시 (${rankLabel(straightHigh)} 하이)`;
    tiebreaker = [8, straightHigh];
    bestCards = straightOrdered;
  } else if (groups[0].length === 4) {
    const quadRank = groups[0][0].rank;
    const kicker = groups[1][0].rank;
    rank = 7;
    name = `포카드 (${rankLabel(quadRank)})`;
    tiebreaker = [7, quadRank, kicker];
    bestCards = [...groups[0], ...groups[1]];
  } else if (groups[0].length === 3 && groups[1].length === 2) {
    const tripRank = groups[0][0].rank;
    const pairRank = groups[1][0].rank;
    rank = 6;
    name = `풀하우스 (${rankLabel(tripRank)}, ${rankLabel(pairRank)})`;
    tiebreaker = [6, tripRank, pairRank];
    bestCards = [...groups[0], ...groups[1]];
  } else if (isFlush) {
    const ranks = sorted.map((c) => c.rank);
    rank = 5;
    name = `플러시 (${rankLabel(ranks[0])} 하이)`;
    tiebreaker = [5, ...ranks];
    bestCards = sorted;
  } else if (straightHigh !== null && straightOrdered) {
    rank = 4;
    name = `스트레이트 (${rankLabel(straightHigh)} 하이)`;
    tiebreaker = [4, straightHigh];
    bestCards = straightOrdered;
  } else if (groups[0].length === 3) {
    const tripRank = groups[0][0].rank;
    const k1 = groups[1][0].rank;
    const k2 = groups[2][0].rank;
    rank = 3;
    name = `트리플 (${rankLabel(tripRank)})`;
    tiebreaker = [3, tripRank, k1, k2];
    bestCards = [...groups[0], ...groups[1], ...groups[2]];
  } else if (groups[0].length === 2 && groups[1].length === 2) {
    const highPair = groups[0][0].rank;
    const lowPair = groups[1][0].rank;
    const kicker = groups[2][0].rank;
    rank = 2;
    name = `투페어 (${rankLabel(highPair)}, ${rankLabel(lowPair)})`;
    tiebreaker = [2, highPair, lowPair, kicker];
    bestCards = [...groups[0], ...groups[1], ...groups[2]];
  } else if (groups[0].length === 2) {
    const pairRank = groups[0][0].rank;
    const k1 = groups[1][0].rank;
    const k2 = groups[2][0].rank;
    const k3 = groups[3][0].rank;
    rank = 1;
    name = `원페어 (${rankLabel(pairRank)})`;
    tiebreaker = [1, pairRank, k1, k2, k3];
    bestCards = [...groups[0], ...groups[1], ...groups[2], ...groups[3]];
  } else {
    const ranks = sorted.map((c) => c.rank);
    rank = 0;
    name = `하이카드 (${rankLabel(ranks[0])})`;
    tiebreaker = [0, ...ranks];
    bestCards = sorted;
  }

  return {
    rank,
    name,
    tiebreaker,
    score: encodeTiebreaker(tiebreaker),
    bestFive: bestCards.map((c) => c.code as CardCode),
  };
}

/**
 * Evaluates 5, 6, or 7 cards by exhaustively evaluating every 5-card combination
 * (1 for 5 cards, 6 for 6 cards, 21 for 7 cards) and returning the strongest hand.
 */
export function evaluateHand(cards: readonly string[]): EvaluatedHand {
  const parsed = parseAndValidateCards(cards, 5, 7);
  const n = parsed.length;

  let best: EvaluatedHand | null = null;

  for (let i = 0; i <= n - 5; i++) {
    for (let j = i + 1; j <= n - 4; j++) {
      for (let k = j + 1; k <= n - 3; k++) {
        for (let l = k + 1; l <= n - 2; l++) {
          for (let m = l + 1; m <= n - 1; m++) {
            const candidate = evaluateFiveParsedCards([
              parsed[i],
              parsed[j],
              parsed[k],
              parsed[l],
              parsed[m],
            ]);
            if (best === null || compareHands(candidate, best) > 0) {
              best = candidate;
            }
          }
        }
      }
    }
  }

  if (best === null) {
    throw new Error('Failed to evaluate hand.');
  }

  return best;
}
