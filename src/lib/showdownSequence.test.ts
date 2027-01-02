import { describe, expect, it } from 'vitest';
import type { HandSettlementRecord } from '../types/game';
import {
  buildShowdownHighlightState,
  buildShowdownRevealPlan,
  computeShowdownRevealOrder,
  FOLD_WIN_AUTO_NEXT_MS,
  formatCompactHandName,
  formatShowdownResultSummary,
  getAutoNextHandDelayMs,
  HEADS_UP_SUSPENSE_MS,
  MULTIWAY_REVEAL_INTERVAL_MS,
  MULTIWAY_SUSPENSE_MS,
  NON_HOST_AUTO_NEXT_FAILOVER_MS,
  REVEAL_FOCUS_DURATION_MS,
  SHOWDOWN_AUTO_NEXT_MS,
  SHOWDOWN_INITIAL_DELAY_MS,
  SHOWDOWN_STALE_SAFETY_MARGIN_MS,
  SHOWDOWN_SUSPENSE_MS,
} from './showdownSequence';

function makeShowdownSettlement(
  overrides: Partial<HandSettlementRecord['result_json']> = {},
  settlementType: 'showdown' | 'fold_win' = 'showdown',
): HandSettlementRecord {
  return {
    room_id: 'room-1',
    hand_number: 5,
    settlement_type: settlementType,
    created_at: '2027-01-02T08:00:00.000Z',
    result_json: {
      settlementType,
      communityCards: overrides.communityCards ?? ['Ac', 'Kd', '7h', '4s', '2c'],
      contenders: overrides.contenders ?? [
        {
          playerId: 'p0',
          userId: 'u0',
          nickname: '철수',
          cards: ['Ah', 'Ks'],
          handRank: 2,
          handName: '투페어 (A, K)',
          bestFive: ['Ah', 'Ac', 'Ks', 'Kd', '7h'],
          score: 200,
        },
        {
          playerId: 'p2',
          userId: 'u2',
          nickname: '영희',
          cards: ['Qh', 'Qd'],
          handRank: 1,
          handName: '원페어 (Q)',
          bestFive: ['Qh', 'Qd', 'Ac', 'Kd', '7h'],
          score: 100,
        },
      ],
      potResults: overrides.potResults ?? [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 1200,
          eligibleUserIds: ['p0', 'p2'],
          winnerUserIds: ['p0'],
          winningHandName: '투페어 (A, K)',
          payouts: { p0: 1200 },
          oddChipUserIds: [],
        },
      ],
      payouts: overrides.payouts ?? { p0: 1200 },
      uncalledRefunds: overrides.uncalledRefunds ?? {},
      totalReturns: overrides.totalReturns ?? { p0: 1200 },
      summaryText: overrides.summaryText ?? '철수 메인 팟 1,200 획득',
    },
  };
}

describe('Showdown Option A Pacing, Reveal Focus, Auto-Next Timers & Hero Flip Exclusion', () => {
  it('enforces Option A timing constants, unified 1.2s suspense, 5s/8s countdowns, and safe failover margins', () => {
    expect(SHOWDOWN_INITIAL_DELAY_MS).toBe(400);
    expect(MULTIWAY_REVEAL_INTERVAL_MS).toBe(1000);
    expect(REVEAL_FOCUS_DURATION_MS).toBe(900);
    expect(SHOWDOWN_SUSPENSE_MS).toBe(1200);
    expect(HEADS_UP_SUSPENSE_MS).toBe(1200);
    expect(MULTIWAY_SUSPENSE_MS).toBe(1200);
    expect(FOLD_WIN_AUTO_NEXT_MS).toBe(5000);
    expect(SHOWDOWN_AUTO_NEXT_MS).toBe(8000);
    expect(SHOWDOWN_STALE_SAFETY_MARGIN_MS).toBe(4000);
    expect(getAutoNextHandDelayMs('fold_win')).toBe(5000);
    expect(getAutoNextHandDelayMs('showdown')).toBe(8000);
    // Non-host failover must comfortably exceed max 1-seat difference (1.0s) + network jitter
    expect(NON_HOST_AUTO_NEXT_FAILOVER_MS).toBeGreaterThanOrEqual(2000);
  });

  it('orders multiway showdown starting from river last aggressor clockwise, or left of dealer on check-around', () => {
    const contenders = [
      { id: 'p0', seat_index: 0 },
      { id: 'p1', seat_index: 1 },
      { id: 'p3', seat_index: 3 },
      { id: 'p5', seat_index: 5 },
    ];

    expect(computeShowdownRevealOrder(contenders, 0, 3)).toEqual(['p3', 'p5', 'p0', 'p1']);
    expect(computeShowdownRevealOrder(contenders, 1, null)).toEqual(['p3', 'p5', 'p0', 'p1']);
    expect(computeShowdownRevealOrder(contenders, 5, null)).toEqual(['p0', 'p1', 'p3', 'p5']);
  });

  it('computes Option A reveal plans across fold, heads-up, 3-way, 6-way, and pre-revealed all-in showdowns', () => {
    const sixPlayers = [0, 1, 2, 3, 4, 5].map((seat) => ({
      id: `p${seat}`,
      user_id: `u${seat}`,
      seat_index: seat,
      is_eliminated: false,
      is_folded: false,
    }));

    // 1) Fold win -> immediate settled (0ms) + 5s countdown
    const foldPlan = buildShowdownRevealPlan({
      settlement: makeShowdownSettlement({ contenders: [] }, 'fold_win'),
      players: sixPlayers,
      dealerSeat: 0,
      riverLastAggressorSeat: null,
      wasPreRiverAllInReveal: false,
      myPlayerId: 'p0',
    });
    expect(foldPlan.mode).toBe('fold_win');
    expect(foldPlan.initialDelayMs).toBe(0);
    expect(foldPlan.revealQueueIds).toEqual([]);
    expect(foldPlan.suspenseMs).toBe(0);
    expect(foldPlan.autoNextDelayMs).toBe(5000);
    expect(foldPlan.estimatedRevealDurationMs).toBe(0);
    expect(foldPlan.staleSkipThresholdMs).toBe(9000);

    // 2) 2-way Heads-up with me ('p0'): 400ms pre-flip wait -> opponent opens -> 1200ms suspense (1.6s) -> 8s countdown
    const headsUpPlan = buildShowdownRevealPlan({
      settlement: makeShowdownSettlement(),
      players: sixPlayers,
      dealerSeat: 0,
      riverLastAggressorSeat: 2,
      wasPreRiverAllInReveal: false,
      myPlayerId: 'p0',
    });
    expect(headsUpPlan.mode).toBe('heads_up');
    expect(headsUpPlan.allContenderIds).toEqual(['p2', 'p0']);
    expect(headsUpPlan.alreadyVisibleIds).toEqual(['p0']);
    expect(headsUpPlan.revealQueueIds).toEqual(['p2']);
    expect(headsUpPlan.initialDelayMs).toBe(400);
    expect(headsUpPlan.revealIntervalMs).toBe(0);
    expect(headsUpPlan.suspenseMs).toBe(1200);
    expect(headsUpPlan.estimatedRevealDurationMs).toBe(1600);
    expect(headsUpPlan.autoNextDelayMs).toBe(8000);
    expect(headsUpPlan.staleSkipThresholdMs).toBe(13600);

    // 3) 3-way Multiway with me ('p0'):
    //    400ms wait + 2 opponents * 1000ms + 1200ms suspense = 3600ms -> 8s countdown (+ 4s margin = 15.6s)
    const threeWaySettlement = makeShowdownSettlement({
      contenders: [
        {
          playerId: 'p0',
          userId: 'u0',
          nickname: '나',
          cards: ['Ah', 'Ks'],
          handRank: 2,
          handName: '투페어 (A, K)',
          bestFive: ['Ah', 'Ac', 'Ks', 'Kd', '7h'],
          score: 200,
        },
        {
          playerId: 'p2',
          userId: 'u2',
          nickname: '영희',
          cards: ['Qh', 'Qd'],
          handRank: 1,
          handName: '원페어 (Q)',
          bestFive: ['Qh', 'Qd', 'Ac', 'Kd', '7h'],
          score: 100,
        },
        {
          playerId: 'p4',
          userId: 'u4',
          nickname: '민수',
          cards: ['Jh', 'Td'],
          handRank: 0,
          handName: '하이카드 (A)',
          bestFive: ['Ac', 'Kd', 'Jh', 'Td', '7h'],
          score: 50,
        },
      ],
    });
    const threeWayWithMe = buildShowdownRevealPlan({
      settlement: threeWaySettlement,
      players: sixPlayers,
      dealerSeat: 0,
      riverLastAggressorSeat: 4,
      wasPreRiverAllInReveal: false,
      myPlayerId: 'p0',
    });
    expect(threeWayWithMe.mode).toBe('multiway');
    expect(threeWayWithMe.allContenderIds).toEqual(['p4', 'p0', 'p2']);
    expect(threeWayWithMe.alreadyVisibleIds).toEqual(['p0']);
    expect(threeWayWithMe.revealQueueIds).toEqual(['p4', 'p2']);
    expect(threeWayWithMe.initialDelayMs).toBe(400);
    expect(threeWayWithMe.revealIntervalMs).toBe(1000);
    expect(threeWayWithMe.suspenseMs).toBe(1200);
    expect(threeWayWithMe.estimatedRevealDurationMs).toBe(3600);
    expect(threeWayWithMe.staleSkipThresholdMs).toBe(15600);

    // 4) Pre-river All-In Runout (all contenders already open before river):
    //    0ms initial wait, 0 flips, 1200ms unified suspense -> 8s countdown (+ 4s margin = 13.2s)
    const fullAllInPlan = buildShowdownRevealPlan({
      settlement: threeWaySettlement,
      players: sixPlayers,
      dealerSeat: 0,
      riverLastAggressorSeat: null,
      wasPreRiverAllInReveal: true,
      myPlayerId: 'p0',
    });
    expect(fullAllInPlan.mode).toBe('pre_revealed');
    expect(fullAllInPlan.initialDelayMs).toBe(0);
    expect(fullAllInPlan.revealQueueIds).toEqual([]);
    expect(fullAllInPlan.suspenseMs).toBe(1200);
    expect(fullAllInPlan.estimatedRevealDurationMs).toBe(1200);
    expect(fullAllInPlan.staleSkipThresholdMs).toBe(13200);

    // 5) 6-player Full Multiway:
    //    - Contender (me + 5 opponents): 400 + 5*1000 + 1200 = 6.6s reveal -> + 8s + 4s = 18.6s stale threshold
    //    - Spectator (6 opponents):      400 + 6*1000 + 1200 = 7.6s reveal -> + 8s + 4s = 19.6s stale threshold
    const sixWaySettlement = makeShowdownSettlement({
      contenders: sixPlayers.map((p, idx) => ({
        playerId: p.id,
        userId: p.user_id,
        nickname: `유저${idx}`,
        cards: ['Ah', 'Ks'],
        handRank: 1,
        handName: '원페어 (A)',
        bestFive: ['Ah', 'Ac', 'Kd', '7h', '4s'],
        score: 100 - idx,
      })),
    });

    const sixWayContenderPlan = buildShowdownRevealPlan({
      settlement: sixWaySettlement,
      players: sixPlayers,
      dealerSeat: 0,
      riverLastAggressorSeat: null,
      wasPreRiverAllInReveal: false,
      myPlayerId: 'p0',
    });
    expect(sixWayContenderPlan.revealQueueIds).toHaveLength(5);
    expect(sixWayContenderPlan.estimatedRevealDurationMs).toBe(6600);
    expect(sixWayContenderPlan.staleSkipThresholdMs).toBe(18600);

    const sixWaySpectatorPlan = buildShowdownRevealPlan({
      settlement: sixWaySettlement,
      players: sixPlayers,
      dealerSeat: 0,
      riverLastAggressorSeat: null,
      wasPreRiverAllInReveal: false,
      myPlayerId: null,
    });
    expect(sixWaySpectatorPlan.revealQueueIds).toHaveLength(6);
    expect(sixWaySpectatorPlan.estimatedRevealDurationMs).toBe(7600);
    expect(sixWaySpectatorPlan.staleSkipThresholdMs).toBe(19600);
  });

  it('formats all 10 Korean hand categories into crisp mini badges and summaries', () => {
    expect(formatCompactHandName('하이카드 (A)')).toBe('A 하이');
    expect(formatCompactHandName('원페어 (K)')).toBe('K 원페어');
    expect(formatCompactHandName('투페어 (A, K)')).toBe('A·K 투페어');
    expect(formatCompactHandName('트리플 (Q)')).toBe('Q 트리플');
    expect(formatCompactHandName('스트레이트 (10 하이)')).toBe('10 스트레이트');
    expect(formatCompactHandName('플러시 (A 하이)')).toBe('A 플러시');
    expect(formatCompactHandName('풀하우스 (K, 7)')).toBe('K·7 풀하우스');
    expect(formatCompactHandName('포카드 (J)')).toBe('J 포카드');
    expect(formatCompactHandName('스트레이트 플러시 (9 하이)')).toBe('9 스트레이트 플러시');
    expect(formatCompactHandName('로얄 스트레이트 플러시')).toBe('로얄 플러시');
  });

  it('gates best-5 highlights strictly on settled stage and highlights split-pot winners accurately', () => {
    const board = ['Ac', 'Kh', 'Qh', 'Jc', '9s'];
    const splitSettlement = makeShowdownSettlement({
      communityCards: board,
      contenders: [
        {
          playerId: 'p0',
          userId: 'u0',
          nickname: '철수',
          cards: ['As', '2d'],
          handRank: 1,
          handName: '원페어 (A)',
          bestFive: ['As', 'Ac', 'Kh', 'Qh', 'Jc'],
          score: 150,
        },
        {
          playerId: 'p1',
          userId: 'u1',
          nickname: '영희',
          cards: ['Ad', '3c'],
          handRank: 1,
          handName: '원페어 (A)',
          bestFive: ['Ad', 'Ac', 'Kh', 'Qh', 'Jc'],
          score: 150,
        },
      ],
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 1200,
          eligibleUserIds: ['p0', 'p1'],
          winnerUserIds: ['p0', 'p1'],
          winningHandName: '원페어 (A)',
          payouts: { p0: 600, p1: 600 },
          oddChipUserIds: [],
        },
      ],
    });

    expect(buildShowdownHighlightState(splitSettlement, 0, board, 'revealing').isActive).toBe(false);
    expect(buildShowdownHighlightState(splitSettlement, 0, board, 'suspense').isActive).toBe(false);

    const settledHighlight = buildShowdownHighlightState(splitSettlement, 0, board, 'settled');
    expect(settledHighlight.isActive).toBe(true);
    expect(settledHighlight.boardBestFive.has('Ac')).toBe(true);
    expect(settledHighlight.boardBestFive.has('9s')).toBe(false);
    expect(settledHighlight.bestFiveByPlayerId.get('p0')?.has('As')).toBe(true);
    expect(settledHighlight.bestFiveByPlayerId.get('p0')?.has('2d')).toBe(false);
    expect(settledHighlight.bestFiveByPlayerId.get('p1')?.has('Ad')).toBe(true);
    expect(settledHighlight.bestFiveByPlayerId.get('p1')?.has('3c')).toBe(false);
  });

  it('formats single-winner, split-pot (equal & odd chip), and fold-win compact action bar summaries', () => {
    const players = [
      { id: 'p0', user_id: 'u0', nickname: '철수' },
      { id: 'p1', user_id: 'u1', nickname: '영희' },
    ];

    expect(formatShowdownResultSummary(makeShowdownSettlement(), players, 0).headline).toBe(
      '철수 · A·K 투페어 (+1,200)',
    );

    const equalSplit = makeShowdownSettlement({
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 1200,
          eligibleUserIds: ['p0', 'p1'],
          winnerUserIds: ['p0', 'p1'],
          winningHandName: '원페어 (A)',
          payouts: { p0: 600, p1: 600 },
          oddChipUserIds: [],
        },
      ],
    });
    expect(formatShowdownResultSummary(equalSplit, players, 0).headline).toBe(
      '스플릿 · 철수, 영희 · A 원페어 (+600)',
    );

    const oddSplit = makeShowdownSettlement({
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 1201,
          eligibleUserIds: ['p0', 'p1'],
          winnerUserIds: ['p0', 'p1'],
          winningHandName: '원페어 (A)',
          payouts: { p0: 601, p1: 600 },
          oddChipUserIds: ['p0'],
        },
      ],
    });
    expect(formatShowdownResultSummary(oddSplit, players, 0).headline).toBe(
      '스플릿 · 철수 (+601), 영희 (+600) · A 원페어',
    );

    const foldWin = makeShowdownSettlement(
      {
        contenders: [],
        potResults: [
          {
            potIndex: 0,
            potName: '메인 팟',
            potAmount: 340,
            eligibleUserIds: ['p0'],
            winnerUserIds: ['p0'],
            winningHandName: null,
            payouts: { p0: 340 },
            oddChipUserIds: [],
          },
        ],
      },
      'fold_win',
    );
    expect(formatShowdownResultSummary(foldWin, players, 0).headline).toBe(
      '철수 · 전원 폴드 승리 (+340)',
    );
  });
});
