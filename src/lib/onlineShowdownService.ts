import type {
  CommunityStreet,
  HandSettlementPayload,
  Player,
  PlayerHoleCards,
  Room,
  SettlementPotSummary,
  ShowdownContenderSummary,
} from '../types/game';
import {
  type EvaluatedHand,
  type PlayerContribution,
  type PotDistributionResult,
  distributePots,
  evaluateHand,
} from './poker';
import { getSeatOrderFromLeftOfButton } from './pokerEngine';
import {
  dealCommunityCards,
  dealOnlineHand,
  fetchVisibleHoleCards,
  revealShowdownCards,
  settleOnlineHand,
} from './roomService';

/**
 * Decoupled online showdown & settlement calculation/RPC service.
 *
 * Designed so that in Phase 3 (public MMR mode), only the orchestration calls
 * in this module need to be relocated to a Supabase Edge Function while keeping
 * `src/lib/poker/` 100% unchanged.
 */

export function getNextRunoutStreet(communityCardsCount: number): CommunityStreet | null {
  if (communityCardsCount === 0) return 'flop';
  if (communityCardsCount === 3) return 'turn';
  if (communityCardsCount === 4) return 'river';
  return null;
}

function buildContributions(players: Player[]): PlayerContribution[] {
  return players
    .filter((p) => !p.is_eliminated || p.total_hand_bet > 0)
    .map((p) => ({
      userId: p.user_id,
      totalContributed: p.total_hand_bet,
      isFolded: p.is_eliminated || p.is_folded,
    }));
}

function mapPotResultsWithOddChips(dist: PotDistributionResult): SettlementPotSummary[] {
  return dist.potResults.map((pot) => {
    const winnerCount = pot.winnerUserIds.length;
    const oddChipUserIds: string[] = [];

    if (winnerCount > 1 && pot.potAmount % winnerCount > 0) {
      const baseShare = Math.floor(pot.potAmount / winnerCount);
      for (const uid of pot.winnerUserIds) {
        if ((pot.payouts[uid] ?? 0) > baseShare) {
          oddChipUserIds.push(uid);
        }
      }
    }

    return {
      potIndex: pot.potIndex,
      potName: pot.potName,
      potAmount: pot.potAmount,
      eligibleUserIds: pot.eligibleUserIds,
      winnerUserIds: pot.winnerUserIds,
      winningHandName: pot.winningHandName,
      payouts: pot.payouts,
      oddChipUserIds,
    };
  });
}

function getNicknameMap(players: Player[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const p of players) {
    map[p.user_id] = p.nickname;
  }
  return map;
}

/**
 * Scenario A pure calculation: fold-win settlement with NO card reveal.
 */
export function computeFoldWinSettlement(
  room: Room,
  players: Player[],
): { totalReturns: Record<string, number>; resultPayload: HandSettlementPayload } {
  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  if (contenders.length !== 1) {
    throw new Error('전원 폴드 정산은 생존자가 정확히 1명일 때만 실행할 수 있습니다.');
  }

  const contributions = buildContributions(players);
  const seatOrderFromLeftOfButton = getSeatOrderFromLeftOfButton(players, room.dealer_seat);

  const dist = distributePots({
    contributions,
    handsByUserId: {},
    seatOrderFromLeftOfButton,
  });

  const soleWinner = contenders[0];
  const wonPotAmount = dist.payouts[soleWinner.user_id] ?? 0;
  const uncalled = dist.uncalledRefunds[soleWinner.user_id] ?? 0;
  const summaryText =
    uncalled > 0
      ? `${soleWinner.nickname} 전원 폴드 승리 (팟 ${wonPotAmount.toLocaleString()} + 반환 ${uncalled.toLocaleString()})`
      : `${soleWinner.nickname} 전원 폴드 승리 (팟 ${wonPotAmount.toLocaleString()} 획득)`;

  const resultPayload: HandSettlementPayload = {
    settlementType: 'fold_win',
    communityCards: [...(room.community_cards ?? [])],
    contenders: [], // Fold-win NEVER reveals hole cards
    potResults: mapPotResultsWithOddChips(dist),
    payouts: dist.payouts,
    uncalledRefunds: dist.uncalledRefunds,
    totalReturns: dist.totalReturns,
    summaryText,
  };

  return {
    totalReturns: dist.totalReturns,
    resultPayload,
  };
}

/**
 * Scenario B pure calculation: 7-card evaluation + side-pot distribution for showdown.
 */
export function computeShowdownSettlement(
  room: Room,
  players: Player[],
  visibleHoleCards: PlayerHoleCards[],
): { totalReturns: Record<string, number>; resultPayload: HandSettlementPayload } {
  const communityCards = room.community_cards ?? [];
  if (communityCards.length !== 5) {
    throw new Error('커뮤니티 카드 5장이 모두 오픈된 뒤 쇼다운을 판정할 수 있습니다.');
  }

  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  if (contenders.length < 2) {
    throw new Error('쇼다운 판정은 생존자가 2명 이상일 때만 실행할 수 있습니다.');
  }

  const holeMap = new Map<string, PlayerHoleCards>();
  for (const row of visibleHoleCards) {
    holeMap.set(row.user_id, row);
  }

  const handsByUserId: Record<string, EvaluatedHand> = {};
  const contenderSummaries: ShowdownContenderSummary[] = [];

  for (const contender of contenders) {
    const holeRow = holeMap.get(contender.user_id);
    if (!holeRow || !holeRow.is_revealed || holeRow.cards.length !== 2) {
      throw new Error(`${contender.nickname}님의 쇼다운 카드가 아직 공개되지 않았습니다.`);
    }

    const evaluated = evaluateHand([...holeRow.cards, ...communityCards]);
    handsByUserId[contender.user_id] = evaluated;
    contenderSummaries.push({
      userId: contender.user_id,
      nickname: contender.nickname,
      cards: [...holeRow.cards],
      handRank: evaluated.rank,
      handName: evaluated.name,
      bestFive: [...evaluated.bestFive],
      score: evaluated.score,
    });
  }

  // Sort contender summaries strongest hand first for display
  contenderSummaries.sort((a, b) => b.score - a.score);

  const contributions = buildContributions(players);
  const seatOrderFromLeftOfButton = getSeatOrderFromLeftOfButton(players, room.dealer_seat);

  const dist = distributePots({
    contributions,
    handsByUserId,
    seatOrderFromLeftOfButton,
  });

  const potResults = mapPotResultsWithOddChips(dist);
  const nickMap = getNicknameMap(players);

  const mainPot = potResults[0];
  let summaryText = '쇼다운 정산 완료';
  if (mainPot) {
    const winnerNames = mainPot.winnerUserIds.map((uid) => nickMap[uid] ?? '플레이어').join(', ');
    const handSuffix = mainPot.winningHandName ? ` · ${mainPot.winningHandName}` : '';
    summaryText =
      potResults.length > 1
        ? `쇼다운 완료 (${mainPot.potName}: ${winnerNames}${handSuffix} 외 ${potResults.length - 1}개 사이드 팟)`
        : `${winnerNames} 쇼다운 승리 (${mainPot.potAmount.toLocaleString()}${handSuffix})`;
  }

  const resultPayload: HandSettlementPayload = {
    settlementType: 'showdown',
    communityCards: [...communityCards],
    contenders: contenderSummaries,
    potResults,
    payouts: dist.payouts,
    uncalledRefunds: dist.uncalledRefunds,
    totalReturns: dist.totalReturns,
    summaryText,
  };

  return {
    totalReturns: dist.totalReturns,
    resultPayload,
  };
}

/**
 * Scenario A execution: fold-win -> settle_online_hand directly (NO card reveal).
 */
export async function executeOnlineFoldWinSettlement(
  room: Room,
  players: Player[],
): Promise<HandSettlementPayload> {
  if (room.game_mode !== 'online') {
    throw new Error('온라인 모드에서만 자동 정산을 호출할 수 있습니다.');
  }

  const { totalReturns, resultPayload } = computeFoldWinSettlement(room, players);
  return settleOnlineHand(room.id, room.hand_number, 'fold_win', totalReturns, resultPayload);
}

/**
 * Scenario B execution: reveal non-folded cards -> fetch revealed cards -> evaluate -> settle_online_hand.
 */
export async function executeOnlineShowdownSettlement(
  room: Room,
  players: Player[],
): Promise<HandSettlementPayload> {
  if (room.game_mode !== 'online') {
    throw new Error('온라인 모드에서만 쇼다운 정산을 호출할 수 있습니다.');
  }

  await revealShowdownCards(room.id);
  const visibleHoleCards = await fetchVisibleHoleCards(room.id, room.hand_number);
  const { totalReturns, resultPayload } = computeShowdownSettlement(room, players, visibleHoleCards);

  return settleOnlineHand(room.id, room.hand_number, 'showdown', totalReturns, resultPayload);
}

/**
 * Scenario C step 1: ensure deck exists (idempotent) & reveal non-folded cards before runout begins.
 */
export async function prepareAllInRunoutReveal(room: Room): Promise<boolean> {
  if (room.game_mode !== 'online') return false;
  if ((room.community_cards ?? []).length === 0) {
    await dealOnlineHand(room.id);
  }
  return revealShowdownCards(room.id);
}

/**
 * Scenario C step 2: open the next single street during all-in runout (idempotent via community_cards.length).
 */
export async function dealNextRunoutStreet(room: Room): Promise<string[]> {
  if (room.game_mode !== 'online') return [];
  const nextStreet = getNextRunoutStreet((room.community_cards ?? []).length);
  if (!nextStreet) return room.community_cards ?? [];
  return dealCommunityCards(room.id, nextStreet);
}
