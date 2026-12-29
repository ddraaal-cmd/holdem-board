import { describe, expect, it } from 'vitest';
import { compareHands, evaluateHand } from '../handEvaluator';
import { calculateSidePots, distributePots } from '../potCalculator';
import type { PlayerContribution, PotDistributionResult } from '../types';

function assertZeroSum(
  contributions: readonly PlayerContribution[],
  result: PotDistributionResult,
): void {
  const totalContributed = contributions.reduce((sum, c) => sum + c.totalContributed, 0);
  const totalPayouts = Object.values(result.payouts).reduce((sum, v) => sum + v, 0);
  const totalUncalled = Object.values(result.uncalledRefunds).reduce((sum, v) => sum + v, 0);
  const totalReturns = Object.values(result.totalReturns).reduce((sum, v) => sum + v, 0);

  expect(totalPayouts + totalUncalled).toBe(totalContributed);
  expect(totalReturns).toBe(totalContributed);
}

describe('Step 2-2: 7-Card Hand Evaluator & Multi-Way Side Pot Calculator', () => {
  it('1. 로얄 스트레이트 플러시 vs 9-하이 스트레이트 플러시', () => {
    const royal = evaluateHand(['As', 'Ks', 'Qs', 'Js', 'Ts', '2d', '3c']);
    const nineHighSF = evaluateHand(['9h', '8h', '7h', '6h', '5h', 'Ad', 'Kc']);

    expect(royal.rank).toBe(9);
    expect(royal.name).toBe('로얄 스트레이트 플러시');
    expect(royal.bestFive).toEqual(['As', 'Ks', 'Qs', 'Js', 'Ts']);

    expect(nineHighSF.rank).toBe(8);
    expect(nineHighSF.name).toBe('스트레이트 플러시 (9 하이)');
    expect(nineHighSF.bestFive).toEqual(['9h', '8h', '7h', '6h', '5h']);

    expect(compareHands(royal, nineHighSF)).toBe(1);
    expect(compareHands(nineHighSF, royal)).toBe(-1);
    expect(royal.score).toBeGreaterThan(nineHighSF.score);
  });

  it('2. 휠 스트레이트 플러시(A-2-3-4-5) vs 6-하이 스트레이트 플러시(2-3-4-5-6)', () => {
    const wheelSF = evaluateHand(['As', '2s', '3s', '4s', '5s', 'Kd', 'Qc']);
    const sixHighSF = evaluateHand(['2s', '3s', '4s', '5s', '6s', 'Kd', 'Qc']);

    expect(wheelSF.rank).toBe(8);
    expect(wheelSF.name).toBe('스트레이트 플러시 (5 하이)');
    expect(wheelSF.tiebreaker).toEqual([8, 5]);
    expect(wheelSF.bestFive).toEqual(['5s', '4s', '3s', '2s', 'As']);

    expect(sixHighSF.rank).toBe(8);
    expect(sixHighSF.name).toBe('스트레이트 플러시 (6 하이)');
    expect(sixHighSF.tiebreaker).toEqual([8, 6]);
    expect(sixHighSF.bestFive).toEqual(['6s', '5s', '4s', '3s', '2s']);

    expect(compareHands(wheelSF, sixHighSF)).toBe(-1);
    expect(compareHands(sixHighSF, wheelSF)).toBe(1);
    expect(sixHighSF.score).toBeGreaterThan(wheelSF.score);
  });

  it('3. 휠 스트레이트(A-2-3-4-5) vs 6-하이 스트레이트(2-3-4-5-6)', () => {
    const wheel = evaluateHand(['As', '2h', '3d', '4c', '5s', 'Kh', 'Qd']);
    const sixHigh = evaluateHand(['2h', '3d', '4c', '5s', '6c', 'Kh', 'Qd']);

    expect(wheel.rank).toBe(4);
    expect(wheel.name).toBe('스트레이트 (5 하이)');
    expect(wheel.tiebreaker).toEqual([4, 5]);
    expect(wheel.bestFive).toEqual(['5s', '4c', '3d', '2h', 'As']);

    expect(sixHigh.rank).toBe(4);
    expect(sixHigh.name).toBe('스트레이트 (6 하이)');
    expect(sixHigh.tiebreaker).toEqual([4, 6]);

    expect(compareHands(wheel, sixHigh)).toBe(-1);
    expect(compareHands(sixHigh, wheel)).toBe(1);
  });

  it('4. 7장 트리플 2개(AAA + KKK + 2) → 풀하우스(A, K)', () => {
    const hand = evaluateHand(['As', 'Ah', 'Ad', 'Ks', 'Kh', 'Kd', '2c']);

    expect(hand.rank).toBe(6);
    expect(hand.name).toBe('풀하우스 (A, K)');
    expect(hand.tiebreaker).toEqual([6, 14, 13]);
    expect(hand.bestFive.slice(0, 3)).toEqual(['As', 'Ah', 'Ad']);
    expect(hand.bestFive.slice(3, 5)).toEqual(['Ks', 'Kh']);
  });

  it('5. 7장 투페어 3쌍(AA + KK + QQ + J) → 키커는 J가 아닌 Q 선택', () => {
    const hand = evaluateHand(['As', 'Ah', 'Ks', 'Kh', 'Qs', 'Qh', 'Jd']);

    expect(hand.rank).toBe(2);
    expect(hand.name).toBe('투페어 (A, K)');
    expect(hand.tiebreaker).toEqual([2, 14, 13, 12]);
    expect(hand.bestFive).toEqual(['As', 'Ah', 'Ks', 'Kh', 'Qs']);
  });

  it('6. 7장 중 같은 무늬 6장 플러시(최상위 5장 선택) + 보드 5장 공유(보드 플레이 무승부)', () => {
    // 6 spades -> must pick A, K, J, 9, 6 (drop 3s and 2d)
    const sixSpades = evaluateHand(['As', 'Ks', 'Js', '9s', '6s', '3s', '2d']);
    expect(sixSpades.rank).toBe(5);
    expect(sixSpades.name).toBe('플러시 (A 하이)');
    expect(sixSpades.tiebreaker).toEqual([5, 14, 13, 11, 9, 6]);
    expect(sixSpades.bestFive).toEqual(['As', 'Ks', 'Js', '9s', '6s']);

    // Playing the board: board has A-K-Q-J-T rainbow straight; both players hold low cards
    const board = ['As', 'Kh', 'Qd', 'Jc', 'Ts'];
    const p1 = evaluateHand([...board, '2c', '3d']);
    const p2 = evaluateHand([...board, '4h', '5s']);

    expect(p1.rank).toBe(4);
    expect(p2.rank).toBe(4);
    expect(compareHands(p1, p2)).toBe(0);
    expect(p1.score).toBe(p2.score);
  });

  it('7. 5번째 키커까지 비교하는 초미세 승부(원페어/하이카드) + 잘못된/중복 카드 입력 에러 방어', () => {
    // One Pair: same pair (As) + same 1st & 2nd kickers (K, Q), decided by 3rd kicker (9 vs 8)
    const pairStrong = evaluateHand(['As', 'Ah', 'Kd', 'Qc', '9s', '4d', '2c']);
    const pairWeak = evaluateHand(['Ad', 'Ac', 'Kh', 'Qs', '8h', '4c', '2d']);
    expect(pairStrong.rank).toBe(1);
    expect(pairWeak.rank).toBe(1);
    expect(compareHands(pairStrong, pairWeak)).toBe(1);

    // High Card: same top 4 cards (A, K, Q, J), decided by 5th card (9 vs 8)
    const highStrong = evaluateHand(['As', 'Kh', 'Qd', 'Jc', '9s', '3h', '2d']);
    const highWeak = evaluateHand(['Ad', 'Kc', 'Qh', 'Js', '8d', '3c', '2s']);
    expect(highStrong.rank).toBe(0);
    expect(highWeak.rank).toBe(0);
    expect(compareHands(highStrong, highWeak)).toBe(1);

    // Invalid inputs must throw immediately
    expect(() => evaluateHand(['10s', 'Kh', 'Qd', 'Jc', '9s'])).toThrow(); // '10s' invalid (must be 'Ts')
    expect(() => evaluateHand(['As', 'As', 'Qd', 'Jc', '9s'])).toThrow(); // duplicate card
    expect(() => evaluateHand(['As', 'Kh', 'Qd', 'Jc'])).toThrow(); // < 5 cards
    expect(() => evaluateHand(['As', 'Kh', 'Qd', 'Jc', '9s', '8h', '7d', '6c'])).toThrow(); // > 7 cards
    expect(() => evaluateHand(['Ax', 'Kh', 'Qd', 'Jc', '9s'])).toThrow(); // invalid suit

    // Invalid chip amounts must throw immediately
    expect(() =>
      calculateSidePots([{ userId: 'A', totalContributed: -10, isFolded: false }]),
    ).toThrow();
    expect(() =>
      calculateSidePots([{ userId: 'A', totalContributed: 10.5, isFolded: false }]),
    ).toThrow();
  });

  it('8. SB(5)·BB(10) 폴드 데드머니 + A(100)·B(100) 쇼다운 → 유령 사이드 팟 없이 메인 팟 1개(215)로 병합', () => {
    const contributions: PlayerContribution[] = [
      { userId: 'SB', totalContributed: 5, isFolded: true },
      { userId: 'BB', totalContributed: 10, isFolded: true },
      { userId: 'A', totalContributed: 100, isFolded: false },
      { userId: 'B', totalContributed: 100, isFolded: false },
    ];

    const sidePotRes = calculateSidePots(contributions);
    expect(sidePotRes.pots).toHaveLength(1);
    expect(sidePotRes.pots[0]).toEqual({
      index: 0,
      name: '메인 팟',
      amount: 215,
      eligibleUserIds: ['A', 'B'],
    });
    expect(sidePotRes.uncalledRefunds).toEqual({});
    expect(sidePotRes.totalPotAmount).toBe(215);

    const dist = distributePots({
      contributions,
      handsByUserId: {
        A: evaluateHand(['As', 'Ah', 'Kd', '7c', '2s']),
        B: evaluateHand(['Ks', 'Kh', 'Kd', '7c', '2s']),
      },
      seatOrderFromLeftOfButton: ['SB', 'BB', 'A', 'B'],
    });

    expect(dist.payouts).toEqual({ B: 215 });
    expect(dist.uncalledRefunds).toEqual({});
    expect(dist.totalReturns).toEqual({ B: 215 });
    assertZeroSum(contributions, dist);
  });

  it('9. 3인 다중 올인 + 중간 폴드 데드머니 + 언콜드 벳 동시 발생 (A 100, B 300 폴드, C 500)', () => {
    const contributions: PlayerContribution[] = [
      { userId: 'A', totalContributed: 100, isFolded: false },
      { userId: 'B', totalContributed: 300, isFolded: true },
      { userId: 'C', totalContributed: 500, isFolded: false },
    ];

    const sidePotRes = calculateSidePots(contributions);
    expect(sidePotRes.pots).toHaveLength(2);
    expect(sidePotRes.pots[0]).toEqual({
      index: 0,
      name: '메인 팟',
      amount: 300,
      eligibleUserIds: ['A', 'C'],
    });
    expect(sidePotRes.pots[1]).toEqual({
      index: 1,
      name: '사이드 팟 1',
      amount: 400,
      eligibleUserIds: ['C'],
    });
    expect(sidePotRes.uncalledRefunds).toEqual({ C: 200 });
    expect(sidePotRes.totalPotAmount).toBe(700);

    // Suppose A beats C in the main pot; C still claims the 400 dead-money side pot + 200 uncalled
    const dist = distributePots({
      contributions,
      handsByUserId: {
        A: evaluateHand(['As', 'Ks', 'Qs', 'Js', '9s']), // Ace-high flush
        C: evaluateHand(['Qd', 'Qc', 'Qh', '5s', '2d']), // Trips
      },
      seatOrderFromLeftOfButton: ['A', 'B', 'C'],
    });

    expect(dist.payouts).toEqual({ A: 300, C: 400 });
    expect(dist.uncalledRefunds).toEqual({ C: 200 });
    expect(dist.totalReturns).toEqual({ A: 300, C: 600 });
    assertZeroSum(contributions, dist);
  });

  it('10. 3인 다중 올인 역전 시나리오 (숏스택 A 메인 팟 우승, 미들스택 B 사이드 팟 우승, 빅스택 C 패배)', () => {
    const contributions: PlayerContribution[] = [
      { userId: 'A', totalContributed: 100, isFolded: false },
      { userId: 'B', totalContributed: 300, isFolded: false },
      { userId: 'C', totalContributed: 500, isFolded: false },
    ];

    const handsByUserId = {
      A: evaluateHand(['As', 'Ks', 'Qs', 'Js', '8s']), // Flush (1st)
      B: evaluateHand(['Kd', 'Kc', '9h', '9d', '2s']), // Two Pair (2nd)
      C: evaluateHand(['Ah', 'Ad', '7c', '5d', '2h']), // One Pair (3rd)
    };

    const dist = distributePots({
      contributions,
      handsByUserId,
      seatOrderFromLeftOfButton: ['A', 'B', 'C'],
    });

    expect(dist.potResults).toHaveLength(2);
    expect(dist.potResults[0]).toMatchObject({
      potName: '메인 팟',
      potAmount: 300,
      winnerUserIds: ['A'],
      payouts: { A: 300 },
    });
    expect(dist.potResults[1]).toMatchObject({
      potName: '사이드 팟 1',
      potAmount: 400,
      winnerUserIds: ['B'],
      payouts: { B: 400 },
    });

    // Big stack C wins 0 from any pot, only receives uncalled 200 back
    expect(dist.payouts).toEqual({ A: 300, B: 400 });
    expect(dist.uncalledRefunds).toEqual({ C: 200 });
    expect(dist.totalReturns).toEqual({ A: 300, B: 400, C: 200 });
    assertZeroSum(contributions, dist);
  });

  it('11. 3인 스플릿 + 홀수 칩 2개 남음 (101칩 → seatOrderFromLeftOfButton 순서대로 34, 34, 33)', () => {
    // Folded player D adds 2 chips dead money + A/B/C each put 33 -> Main pot 101
    const contributions: PlayerContribution[] = [
      { userId: 'A', totalContributed: 33, isFolded: false },
      { userId: 'B', totalContributed: 33, isFolded: false },
      { userId: 'C', totalContributed: 33, isFolded: false },
      { userId: 'D', totalContributed: 2, isFolded: true },
    ];

    const board = ['As', 'Kh', 'Qd', 'Jc', 'Ts']; // Board straight -> exact 3-way tie
    const dist = distributePots({
      contributions,
      handsByUserId: {
        A: evaluateHand([...board, '2s', '3h']),
        B: evaluateHand([...board, '4d', '5c']),
        C: evaluateHand([...board, '6s', '7h']),
      },
      // Suppose A is BTN, so left-of-button order is B -> C -> D -> A (BTN last!)
      seatOrderFromLeftOfButton: ['B', 'C', 'D', 'A'],
    });

    expect(dist.potResults).toHaveLength(1);
    expect(dist.potResults[0].potAmount).toBe(101);
    expect(dist.potResults[0].winnerUserIds).toEqual(['B', 'C', 'A']);
    expect(dist.payouts).toEqual({ B: 34, C: 34, A: 33 });
    expect(dist.uncalledRefunds).toEqual({});
    expect(dist.totalReturns).toEqual({ B: 34, C: 34, A: 33 });
    assertZeroSum(contributions, dist);
  });

  it('12. 쇼다운 없이 전원 폴드로 1명 단독 생존 시(족보 데이터 없이) 전체 팟 정상 획득', () => {
    const contributions: PlayerContribution[] = [
      { userId: 'A', totalContributed: 150, isFolded: false },
      { userId: 'B', totalContributed: 50, isFolded: true },
      { userId: 'C', totalContributed: 10, isFolded: true },
    ];

    const dist = distributePots({
      contributions,
      handsByUserId: {}, // No showdown hand evaluation needed!
      seatOrderFromLeftOfButton: ['B', 'C', 'A'],
    });

    // Matched dead-money pot = 10*3 + 40*2 = 110 won by A; uncalled bet = 100 refunded to A; total = 210
    expect(dist.potResults).toHaveLength(1);
    expect(dist.potResults[0]).toMatchObject({
      potName: '메인 팟',
      potAmount: 110,
      winnerUserIds: ['A'],
      winningHandName: null,
      payouts: { A: 110 },
    });
    expect(dist.payouts).toEqual({ A: 110 });
    expect(dist.uncalledRefunds).toEqual({ A: 100 });
    expect(dist.totalReturns).toEqual({ A: 210 });
    assertZeroSum(contributions, dist);
  });

  it('13. 6인(6-Max) 풀 테이블 17장 비공개 딜링 + 3단계 다중 올인 사이드 팟 + 언콜드 벳 정산', () => {
    // 6 players x 2 hole cards + 5 board cards = 17 strictly distinct cards from one 52-card deck
    const board = ['Ah', 'Kd', 'Qh', '7c', '2s'];
    const holeCardsByPlayer: Record<string, [string, string]> = {
      P1_SB: ['3c', '4d'], // folded SB (5)
      P2_BB: ['5c', '6d'], // folded BB (10)
      P3_UTG: ['Jh', 'Th'], // Royal-less Ace-high Straight (all-in 100) -> wins Main Pot!
      P4_HJ: ['As', 'Ad'], // Set of Aces (all-in 250) -> wins Side Pot 1!
      P5_CO: ['Ks', 'Kc'], // Set of Kings (all-in 400) -> wins Side Pot 2!
      P6_BTN: ['Qs', 'Qc'], // Set of Queens (bet 600 -> 200 uncalled) -> loses all pots, gets 200 back
    };

    const allDealt = [...board, ...Object.values(holeCardsByPlayer).flat()];
    expect(allDealt).toHaveLength(17);
    expect(new Set(allDealt).size).toBe(17);

    const contributions: PlayerContribution[] = [
      { userId: 'P1_SB', totalContributed: 5, isFolded: true },
      { userId: 'P2_BB', totalContributed: 10, isFolded: true },
      { userId: 'P3_UTG', totalContributed: 100, isFolded: false },
      { userId: 'P4_HJ', totalContributed: 250, isFolded: false },
      { userId: 'P5_CO', totalContributed: 400, isFolded: false },
      { userId: 'P6_BTN', totalContributed: 600, isFolded: false },
    ];

    // Expected pots:
    // Main Pot: 5 (P1) + 10 (P2) + 100*4 (P3,P4,P5,P6) = 415 -> eligible [P3, P4, P5, P6] -> P3 wins (Straight A high)
    // Side Pot 1: (250 - 100) * 3 (P4,P5,P6) = 450 -> eligible [P4, P5, P6] -> P4 wins (Trips A)
    // Side Pot 2: (400 - 250) * 2 (P5,P6) = 300 -> eligible [P5, P6] -> P5 wins (Trips K)
    // Uncalled Bet: 600 - 400 = 200 -> refunded to P6_BTN
    const dist = distributePots({
      contributions,
      handsByUserId: {
        P3_UTG: evaluateHand([...holeCardsByPlayer.P3_UTG, ...board]),
        P4_HJ: evaluateHand([...holeCardsByPlayer.P4_HJ, ...board]),
        P5_CO: evaluateHand([...holeCardsByPlayer.P5_CO, ...board]),
        P6_BTN: evaluateHand([...holeCardsByPlayer.P6_BTN, ...board]),
      },
      seatOrderFromLeftOfButton: ['P1_SB', 'P2_BB', 'P3_UTG', 'P4_HJ', 'P5_CO', 'P6_BTN'],
    });

    expect(dist.potResults).toHaveLength(3);
    expect(dist.potResults[0]).toMatchObject({
      potName: '메인 팟',
      potAmount: 415,
      winnerUserIds: ['P3_UTG'],
    });
    expect(dist.potResults[1]).toMatchObject({
      potName: '사이드 팟 1',
      potAmount: 450,
      winnerUserIds: ['P4_HJ'],
    });
    expect(dist.potResults[2]).toMatchObject({
      potName: '사이드 팟 2',
      potAmount: 300,
      winnerUserIds: ['P5_CO'],
    });
    expect(dist.payouts).toEqual({ P3_UTG: 415, P4_HJ: 450, P5_CO: 300 });
    expect(dist.uncalledRefunds).toEqual({ P6_BTN: 200 });
    expect(dist.totalReturns).toEqual({ P3_UTG: 415, P4_HJ: 450, P5_CO: 300, P6_BTN: 200 });
    assertZeroSum(contributions, dist);
  });

  it('14. 인간 + AI 봇(user_id = null) 혼합 6인 쇼다운·사이드팟 정산 (player.id 기반 식별자 통일)', () => {
    // Simulates DB players rows where AI bots have user_id: null and settlement keys strictly use player.id
    const dbRows = [
      { id: 'pid-human-0', user_id: 'auth-human-0', is_bot: false, seat_index: 0, total_hand_bet: 200, is_folded: false },
      { id: 'pid-bot-1', user_id: null, is_bot: true, seat_index: 1, total_hand_bet: 5, is_folded: true },
      { id: 'pid-bot-2', user_id: null, is_bot: true, seat_index: 2, total_hand_bet: 10, is_folded: true },
      { id: 'pid-bot-3', user_id: null, is_bot: true, seat_index: 3, total_hand_bet: 120, is_folded: false },
      { id: 'pid-bot-4', user_id: null, is_bot: true, seat_index: 4, total_hand_bet: 350, is_folded: false },
      { id: 'pid-bot-5', user_id: null, is_bot: true, seat_index: 5, total_hand_bet: 350, is_folded: true },
    ];

    const contributions: PlayerContribution[] = dbRows.map((p) => ({
      userId: p.id, // Strictly player.id — NEVER p.user_id (which is null for bots)
      totalContributed: p.total_hand_bet,
      isFolded: p.is_folded,
    }));

    const board = ['Js', 'Ts', '9s', '2d', '3c'];
    const seatOrderFromLeftOfButton = dbRows
      .slice(1)
      .concat(dbRows[0])
      .map((p) => p.id);

    const dist = distributePots({
      contributions,
      handsByUserId: {
        'pid-bot-3': evaluateHand(['Qs', '8s', ...board]), // Straight Flush (Q high) -> wins Main Pot!
        'pid-human-0': evaluateHand(['As', 'Ks', ...board]), // Ace-high Flush -> wins Side Pot 1!
        'pid-bot-4': evaluateHand(['Jd', 'Jh', ...board]), // Trips J -> claims Side Pot 2 (dead money vs folded bot-5)!
      },
      seatOrderFromLeftOfButton,
    });

    // Main Pot: 5 + 10 + 120*4 = 495 -> pid-bot-3 (Straight Flush)
    // Side Pot 1: (200 - 120) * 3 (human-0, bot-4, bot-5) = 240 -> pid-human-0 (Flush)
    // Side Pot 2: (350 - 200) * 2 (bot-4, bot-5 folded) = 300 -> pid-bot-4 (sole eligible)
    expect(dist.potResults).toHaveLength(3);
    expect(dist.payouts).toEqual({
      'pid-bot-3': 495,
      'pid-human-0': 240,
      'pid-bot-4': 300,
    });
    expect(dist.uncalledRefunds).toEqual({});
    expect(dist.totalReturns).toEqual({
      'pid-bot-3': 495,
      'pid-human-0': 240,
      'pid-bot-4': 300,
    });
    assertZeroSum(contributions, dist);
  });
});
