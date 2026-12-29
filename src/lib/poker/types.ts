/**
 * Pure TypeScript types and strict input validation helpers for Texas Hold'em
 * hand evaluation and side-pot settlement.
 *
 * Zero external dependencies — safe to reuse across browser UI and server/Edge runtimes.
 */

export type RankChar =
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'
  | 'T'
  | 'J'
  | 'Q'
  | 'K'
  | 'A';

export type SuitChar = 's' | 'h' | 'd' | 'c';

/** 2-character card code, e.g. "As", "Th", "7d", "2c" */
export type CardCode = `${RankChar}${SuitChar}`;

/**
 * 0: 하이카드
 * 1: 원페어
 * 2: 투페어
 * 3: 트리플
 * 4: 스트레이트
 * 5: 플러시
 * 6: 풀하우스
 * 7: 포카드
 * 8: 스트레이트 플러시
 * 9: 로얄 스트레이트 플러시
 */
export type HandRank = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export interface ParsedCard {
  code: CardCode;
  rank: number; // 2..14 (A = 14)
  suit: SuitChar;
}

export interface EvaluatedHand {
  rank: HandRank;
  name: string;
  tiebreaker: number[];
  score: number;
  bestFive: CardCode[];
}

/**
 * 한 핸드 전체(블라인드 포함, 프리플랍~리버 누적) 동안 플레이어가 투입한 총 칩 정보.
 *
 * **중요 계약 (Contract):**
 * `totalContributed`는 현재 스트리트 단일 라운드 베팅액(`current_bet`)이 아니라,
 * **해당 핸드 시작(블라인드 포스팅)부터 쇼다운/폴드 시점까지 누적 투입한 총 칩(`total_hand_bet`)**이어야 합니다.
 */
export interface PlayerContribution {
  /** 참가자 고유 식별자 (`players.id` 기준 — 인간 유저 및 `user_id = null`인 AI 봇 모두 비어 있지 않은 고유값 보장) */
  userId: string;
  /** 해당 핸드 전체(블라인드 포함, 프리플랍~리버 누적) 투입 총 칩 (0 이상의 정수) */
  totalContributed: number;
  /** 해당 핸드에서 폴드했는지 여부 (true면 데드머니로 합산되나 우승 자격 제외) */
  isFolded: boolean;
}

export interface SidePot {
  index: number;
  name: string;
  amount: number;
  eligibleUserIds: string[];
}

export interface SidePotCalculationResult {
  pots: SidePot[];
  uncalledRefunds: Record<string, number>;
  totalPotAmount: number;
}

export interface PotDistributionInput {
  /**
   * 각 플레이어의 핸드 전체(블라인드 포함, 프리플랍~리버 누적) 투입 총 칩 목록.
   */
  contributions: readonly PlayerContribution[];
  /**
   * 쇼다운에 도달한 생존 플레이어들의 평가된 족보 맵 (`userId -> EvaluatedHand`).
   * 전원 폴드로 생존자가 1명뿐이거나 단독 자격 사이드 팟인 경우 비어 있어도 정상 처리됩니다.
   */
  handsByUserId: Readonly<Record<string, EvaluatedHand | undefined>>;
  /**
   * 홀수 칩(Odd Chip) 배분 기준 좌석 순서.
   * 딜러 버튼(BTN) 기준 시계방향 바로 왼쪽 첫 번째 좌석부터 시작해
   * 딜러 버튼 본인이 맨 마지막에 오는 `userId[]` 배열입니다.
   * - 3인 이상: [SB, BB, ..., BTN]
   * - 헤즈업(2인): [BB, BTN(SB)]
   */
  seatOrderFromLeftOfButton: readonly string[];
}

export interface PotWinnerResult {
  potIndex: number;
  potName: string;
  potAmount: number;
  eligibleUserIds: string[];
  winnerUserIds: string[];
  winningHandName: string | null;
  payouts: Record<string, number>;
}

export interface PotDistributionResult {
  potResults: PotWinnerResult[];
  /** 각 플레이어가 팟 승리로 획득한 칩 합계 (언콜드 반환 제외) */
  payouts: Record<string, number>;
  /** 아무도 콜하지 않은 최상단 초과 베팅 반환액 */
  uncalledRefunds: Record<string, number>;
  /** 각 플레이어가 최종 돌려받는 총 칩 (`payouts + uncalledRefunds`) */
  totalReturns: Record<string, number>;
}

export const CARD_CODE_REGEX = /^[2-9TJQKA][shdc]$/;

export const RANK_TO_VALUE: Readonly<Record<RankChar, number>> = {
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

export const VALUE_TO_LABEL: Readonly<Record<number, string>> = {
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
  10: '10',
  11: 'J',
  12: 'Q',
  13: 'K',
  14: 'A',
};

export const SUIT_ORDER: Readonly<Record<SuitChar, number>> = {
  s: 4,
  h: 3,
  d: 2,
  c: 1,
};

export function validateNonNegativeInteger(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid chip amount for ${label}: expected non-negative integer, got ${String(value)}`);
  }
}

export function parseAndValidateCards(
  cards: readonly string[],
  minCards = 5,
  maxCards = 7,
): ParsedCard[] {
  if (!Array.isArray(cards)) {
    throw new Error('Cards input must be an array.');
  }
  if (cards.length < minCards || cards.length > maxCards) {
    throw new Error(
      `Invalid card count: expected between ${minCards} and ${maxCards} cards, got ${cards.length}.`,
    );
  }

  const seen = new Set<string>();
  const parsed: ParsedCard[] = [];

  for (const raw of cards) {
    if (typeof raw !== 'string' || !CARD_CODE_REGEX.test(raw)) {
      throw new Error(`Invalid card code "${String(raw)}": must match /^[2-9TJQKA][shdc]$/.`);
    }
    if (seen.has(raw)) {
      throw new Error(`Duplicate card detected: "${raw}".`);
    }
    seen.add(raw);

    const rankChar = raw[0] as RankChar;
    const suitChar = raw[1] as SuitChar;
    parsed.push({
      code: raw as CardCode,
      rank: RANK_TO_VALUE[rankChar],
      suit: suitChar,
    });
  }

  return parsed;
}
