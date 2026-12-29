import { compareHands } from './handEvaluator';
import {
  type EvaluatedHand,
  type PlayerContribution,
  type PotDistributionInput,
  type PotDistributionResult,
  type PotWinnerResult,
  type SidePot,
  type SidePotCalculationResult,
  validateNonNegativeInteger,
} from './types';

function sameUserSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  for (const id of b) {
    if (!setA.has(id)) return false;
  }
  return true;
}

function validateContributions(contributions: readonly PlayerContribution[]): void {
  if (!Array.isArray(contributions)) {
    throw new Error('Contributions must be an array.');
  }
  const seenUsers = new Set<string>();
  for (const c of contributions) {
    if (!c || typeof c.userId !== 'string' || c.userId.length === 0) {
      throw new Error('Each contribution must have a non-empty userId.');
    }
    if (seenUsers.has(c.userId)) {
      throw new Error(`Duplicate userId in contributions: "${c.userId}".`);
    }
    seenUsers.add(c.userId);
    validateNonNegativeInteger(c.totalContributed, `totalContributed(${c.userId})`);
  }
}

/**
 * 한 핸드 전체(블라인드 포함, 프리플랍~리버 누적) 동안 각 플레이어가 투입한 총 칩(`totalContributed`)을
 * 기반으로 TDA/WSOP 표준 메인 팟·사이드 팟 및 언콜드 벳 반환액을 계산합니다.
 *
 * 규칙:
 * 1. **언콜드 벳 반환 (`uncalledRefunds`)**: 폴드한 플레이어를 포함해서도 2명 이상이 도달하지 못한
 *    최상단 단독 초과 베팅은 팟에 넣지 않고 주인에게 전액 반환합니다.
 * 2. **데드머니(폴드 칩) 처리**: 폴드한 플레이어의 투입액은 도달한 구간의 팟 금액에 합산하되,
 *    `eligibleUserIds`(우승 자격자)에서는 제외합니다.
 * 3. **인접 팟 자동 병합**: SB/BB 폴드 등으로 인해 생긴 인접 구간들이 동일한 `eligibleUserIds` 집합을
 *    가진다면 유령 사이드 팟이 생기지 않도록 하나의 팟으로 합칩니다.
 */
export function calculateSidePots(
  contributions: readonly PlayerContribution[],
): SidePotCalculationResult {
  validateContributions(contributions);

  const uncalledRefunds: Record<string, number> = {};

  // Distinct positive contribution levels sorted ascending
  const levels = Array.from(
    new Set(contributions.filter((c) => c.totalContributed > 0).map((c) => c.totalContributed)),
  ).sort((a, b) => a - b);

  interface RawPot {
    amount: number;
    eligibleUserIds: string[];
  }

  const mergedPots: RawPot[] = [];
  let prevLevel = 0;

  for (const level of levels) {
    const sliceDelta = level - prevLevel;
    const sliceContributors = contributions.filter((c) => c.totalContributed >= level);

    if (sliceContributors.length === 1) {
      // Uncalled excess bet: nobody else (not even folded players) matched above prevLevel
      const sole = sliceContributors[0];
      uncalledRefunds[sole.userId] = (uncalledRefunds[sole.userId] ?? 0) + sliceDelta;
      prevLevel = level;
      continue;
    }

    const sliceAmount = sliceDelta * sliceContributors.length;
    const eligibleUserIds = sliceContributors.filter((c) => !c.isFolded).map((c) => c.userId);

    if (eligibleUserIds.length === 0) {
      // Dead-money-only slice (synthetic edge case): merge into previous pot if present
      if (mergedPots.length > 0) {
        mergedPots[mergedPots.length - 1].amount += sliceAmount;
      } else {
        mergedPots.push({ amount: sliceAmount, eligibleUserIds: [] });
      }
    } else if (
      mergedPots.length > 0 &&
      sameUserSet(mergedPots[mergedPots.length - 1].eligibleUserIds, eligibleUserIds)
    ) {
      // Adjacent slices share identical eligible contenders -> merge to avoid ghost side pots
      mergedPots[mergedPots.length - 1].amount += sliceAmount;
    } else {
      mergedPots.push({ amount: sliceAmount, eligibleUserIds });
    }

    prevLevel = level;
  }

  const pots: SidePot[] = mergedPots.map((pot, idx) => ({
    index: idx,
    name: idx === 0 ? '메인 팟' : `사이드 팟 ${idx}`,
    amount: pot.amount,
    eligibleUserIds: pot.eligibleUserIds,
  }));

  const totalPotAmount = pots.reduce((sum, pot) => sum + pot.amount, 0);

  return {
    pots,
    uncalledRefunds,
    totalPotAmount,
  };
}

/**
 * 사이드 팟 계산 결과와 쇼다운 족보(또는 전원 폴드 단독 생존 상태)를 바탕으로
 * 각 팟의 승자 결정, 홀수 칩(Odd Chip) 배분, 언콜드 벳 반환 및 칩 총량 보존 검증을 수행합니다.
 *
 * - `contributions[*].totalContributed`는 반드시 **해당 핸드 전체(블라인드 포함, 프리플랍~리버 누적) 투입 총 칩**이어야 합니다.
 * - `seatOrderFromLeftOfButton`은 딜러 버튼(BTN) 기준 시계방향 바로 왼쪽 첫 번째 좌석부터 시작해
 *   버튼 본인이 맨 마지막에 오는 `userId[]` 배열입니다.
 */
export function distributePots(input: PotDistributionInput): PotDistributionResult {
  const { contributions, handsByUserId, seatOrderFromLeftOfButton } = input;
  const { pots, uncalledRefunds } = calculateSidePots(contributions);

  const nonFoldedUsers = contributions.filter((c) => !c.isFolded).map((c) => c.userId);
  const totalContributedSum = contributions.reduce((sum, c) => sum + c.totalContributed, 0);

  if (pots.length > 0 && nonFoldedUsers.length === 0) {
    throw new Error('Cannot distribute pots: all players have folded.');
  }

  const seatOrderIndex = new Map<string, number>();
  seatOrderFromLeftOfButton.forEach((uid, idx) => {
    seatOrderIndex.set(uid, idx);
  });

  const payouts: Record<string, number> = {};
  const potResults: PotWinnerResult[] = [];

  for (const pot of pots) {
    // Fallback to sole surviving player if a synthetic dead-money pot had no local eligibles
    const eligible = pot.eligibleUserIds.length > 0 ? pot.eligibleUserIds : nonFoldedUsers;

    if (eligible.length === 0) {
      throw new Error(`No eligible player found for ${pot.name}.`);
    }

    let winners: string[];
    let winningHandName: string | null = null;

    if (eligible.length === 1) {
      // Uncontested pot (fold-to-win or sole-eligible dead-money side pot): no hand required
      winners = [eligible[0]];
      winningHandName = handsByUserId[eligible[0]]?.name ?? null;
    } else {
      // Showdown among 2+ eligible players
      let bestHand: EvaluatedHand | null = null;
      winners = [];

      for (const uid of eligible) {
        const hand = handsByUserId[uid];
        if (!hand) {
          throw new Error(`Missing evaluated hand for showdown contender "${uid}" in ${pot.name}.`);
        }

        if (bestHand === null) {
          bestHand = hand;
          winners = [uid];
        } else {
          const cmp = compareHands(hand, bestHand);
          if (cmp > 0) {
            bestHand = hand;
            winners = [uid];
          } else if (cmp === 0) {
            winners.push(uid);
          }
        }
      }

      winningHandName = bestHand?.name ?? null;
    }

    const baseShare = Math.floor(pot.amount / winners.length);
    const remainder = pot.amount % winners.length;

    // Order winners by seatOrderFromLeftOfButton for deterministic odd-chip assignment
    const orderedWinners = [...winners];
    if (winners.length > 1) {
      if (remainder > 0) {
        for (const uid of orderedWinners) {
          if (!seatOrderIndex.has(uid)) {
            throw new Error(
              `Winner "${uid}" is missing from seatOrderFromLeftOfButton for odd-chip distribution.`,
            );
          }
        }
      }
      orderedWinners.sort((a, b) => {
        const idxA = seatOrderIndex.get(a) ?? Number.MAX_SAFE_INTEGER;
        const idxB = seatOrderIndex.get(b) ?? Number.MAX_SAFE_INTEGER;
        return idxA - idxB;
      });
    }

    const potPayouts: Record<string, number> = {};
    orderedWinners.forEach((uid, idx) => {
      const share = baseShare + (idx < remainder ? 1 : 0);
      if (share > 0) {
        potPayouts[uid] = share;
        payouts[uid] = (payouts[uid] ?? 0) + share;
      }
    });

    potResults.push({
      potIndex: pot.index,
      potName: pot.name,
      potAmount: pot.amount,
      eligibleUserIds: [...eligible],
      winnerUserIds: orderedWinners,
      winningHandName,
      payouts: potPayouts,
    });
  }

  // Build totalReturns = payouts + uncalledRefunds
  const totalReturns: Record<string, number> = {};
  for (const [uid, amount] of Object.entries(payouts)) {
    if (amount > 0) {
      totalReturns[uid] = (totalReturns[uid] ?? 0) + amount;
    }
  }
  for (const [uid, amount] of Object.entries(uncalledRefunds)) {
    if (amount > 0) {
      totalReturns[uid] = (totalReturns[uid] ?? 0) + amount;
    }
  }

  // Zero-Sum Invariant Verification: total payouts + total uncalled refunds === total contributed
  const totalPayoutSum = Object.values(payouts).reduce((sum, v) => sum + v, 0);
  const totalUncalledSum = Object.values(uncalledRefunds).reduce((sum, v) => sum + v, 0);
  const totalReturnsSum = Object.values(totalReturns).reduce((sum, v) => sum + v, 0);

  if (
    totalPayoutSum + totalUncalledSum !== totalContributedSum ||
    totalReturnsSum !== totalContributedSum
  ) {
    throw new Error(
      `Zero-sum chip conservation invariant violated: payouts(${totalPayoutSum}) + uncalled(${totalUncalledSum}) !== contributed(${totalContributedSum}).`,
    );
  }

  return {
    potResults,
    payouts,
    uncalledRefunds,
    totalReturns,
  };
}
