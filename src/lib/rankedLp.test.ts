import { describe, expect, it } from 'vitest';
import {
  RANKED_SIX_MAX_LP_DELTAS,
  calculateEloDelta,
  calculateSinglePlayerLpChange,
  calculateSixMaxRoomLpSettlement,
  computeExpectedForfeitRank,
  formatForfeitResultToast,
  getBaseLpDeltaForRank,
  isLpFloorProtectedSnapshot,
  isPlayerSpectatingEliminated,
} from './rankedLp';

describe('Step 3-3: 6-Max Ranked 2/2/2 Zero-Sum LP Calculator', () => {
  it('applies exact 6-player 2/2/2 micro-graduated zero-sum LP deltas (+30/+15/+5/-5/-15/-30)', () => {
    expect([...RANKED_SIX_MAX_LP_DELTAS]).toEqual([30, 15, 5, -5, -15, -30]);
    expect(RANKED_SIX_MAX_LP_DELTAS.reduce((sum, d) => sum + d, 0)).toBe(0);

    const result = calculateSixMaxRoomLpSettlement({
      isRanked: true,
      gameMode: 'online',
      players: [
        { userId: 'u1', finishRank: 1, chips: 6000, handStartChips: 4000, seatIndex: 0, lpBefore: 1000 },
        { userId: 'u2', finishRank: 2, chips: 0, handStartChips: 2000, seatIndex: 1, lpBefore: 1000 },
        { userId: 'u3', finishRank: 3, chips: 0, handStartChips: 900, seatIndex: 2, lpBefore: 1000 },
        { userId: 'u4', finishRank: 4, chips: 0, handStartChips: 800, seatIndex: 3, lpBefore: 1000 },
        { userId: 'u5', finishRank: 5, chips: 0, handStartChips: 600, seatIndex: 4, lpBefore: 1000 },
        { userId: 'u6', finishRank: 6, chips: 0, handStartChips: 500, seatIndex: 5, lpBefore: 1000 },
      ],
    });

    expect(result.applied).toBe(true);
    expect(result.outcomes.map((o) => [o.userId, o.resolvedRank, o.lpDelta, o.lpAfter])).toEqual([
      ['u1', 1, 30, 1030],
      ['u2', 2, 15, 1015],
      ['u3', 3, 5, 1005],
      ['u4', 4, -5, 995],
      ['u5', 5, -15, 985],
      ['u6', 6, -30, 970],
    ]);

    const deltaSum = result.outcomes.reduce((sum, o) => sum + o.lpDelta, 0);
    expect(deltaSum).toBe(0);
    expect(result.outcomes.filter((o) => o.isFirstPlace).map((o) => o.userId)).toEqual(['u1']);
    expect(result.outcomes.filter((o) => o.isTop3).map((o) => o.userId)).toEqual(['u1', 'u2', 'u3']);
  });

  it('enforces 0 LP floor protection and records exact actual delta (e.g. 10 LP at 6th -> 0 LP, delta -10)', () => {
    const lowLp6th = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 6,
      lpBefore: 10,
    });

    expect(lowLp6th).toEqual({
      applied: true,
      lpBefore: 10,
      tableAvgLp: 10,
      baseDelta: -30,
      eloDelta: 0,
      adjustedDelta: -30,
      shieldApplied: false,
      lpDelta: -10,
      lpAfter: 0,
      floorProtected: true,
    });
    expect(isLpFloorProtectedSnapshot(6, 10, 0)).toBe(true);

    const zeroLp5th = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 5,
      lpBefore: 0,
    });
    expect(zeroLp5th).toEqual({
      applied: true,
      lpBefore: 0,
      tableAvgLp: 0,
      baseDelta: -15,
      eloDelta: 0,
      adjustedDelta: -15,
      shieldApplied: false,
      lpDelta: 0,
      lpAfter: 0,
      floorProtected: true,
    });
    expect(isLpFloorProtectedSnapshot(5, 0, 0)).toBe(true);

    // Exact landing on 0 without clipping (30 LP - 30 = 0) is NOT floor-clipped
    const exactZero = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 6,
      lpBefore: 30,
    });
    expect(exactZero.lpAfter).toBe(0);
    expect(exactZero.lpDelta).toBe(-30);
    expect(exactZero.floorProtected).toBe(false);
    expect(isLpFloorProtectedSnapshot(6, 30, 0)).toBe(false);
  });

  it('strictly excludes private friendly rooms and offline rooms from LP changes', () => {
    const friendlyOnline = calculateSixMaxRoomLpSettlement({
      isRanked: false,
      gameMode: 'online',
      players: [
        { userId: 'u1', finishRank: 1, chips: 6000, handStartChips: 6000, seatIndex: 0, lpBefore: 1000 },
        { userId: 'u2', finishRank: 2, chips: 0, handStartChips: 1000, seatIndex: 1, lpBefore: 1000 },
      ],
    });
    expect(friendlyOnline.applied).toBe(false);
    expect(friendlyOnline.outcomes).toEqual([]);

    const offlineRoom = calculateSixMaxRoomLpSettlement({
      isRanked: true, // even if mistakenly flagged true, offline mode MUST NEVER alter LP
      gameMode: 'offline',
      players: [
        { userId: 'u1', finishRank: 1, chips: 6000, handStartChips: 6000, seatIndex: 0, lpBefore: 1000 },
      ],
    });
    expect(offlineRoom.applied).toBe(false);
    expect(offlineRoom.outcomes).toEqual([]);

    const singleFriendly = calculateSinglePlayerLpChange({
      isRanked: false,
      gameMode: 'online',
      rank: 1,
      lpBefore: 1050,
    });
    expect(singleFriendly.applied).toBe(false);
    expect(singleFriendly.lpDelta).toBe(0);
    expect(singleFriendly.lpAfter).toBe(1050);
  });

  it('resolves duplicate or missing ranks deterministically via ROW_NUMBER tie-breakers', () => {
    // Suppose u2 and u3 busted simultaneously with shared rank 2, and u6 had null finishRank
    const result = calculateSixMaxRoomLpSettlement({
      isRanked: true,
      gameMode: 'online',
      players: [
        { userId: 'u1', finishRank: 1, chips: 6000, handStartChips: 3000, seatIndex: 4, lpBefore: 1000 },
        { userId: 'u3', finishRank: 2, chips: 0, handStartChips: 700, seatIndex: 5, lpBefore: 1000 },
        { userId: 'u2', finishRank: 2, chips: 0, handStartChips: 700, seatIndex: 1, lpBefore: 1000 },
        { userId: 'u4', finishRank: 4, chips: 0, handStartChips: 600, seatIndex: 2, lpBefore: 1000 },
        { userId: 'u5', finishRank: 5, chips: 0, handStartChips: 400, seatIndex: 3, lpBefore: 1000 },
        { userId: 'u6', finishRank: null, chips: 0, handStartChips: 300, seatIndex: 0, lpBefore: 10 },
      ],
    });

    expect(result.outcomes.map((o) => [o.userId, o.resolvedRank, o.lpDelta, o.lpAfter])).toEqual([
      ['u1', 1, 22, 1022], // opp avg ~802 -> Elo brake -8 => +30 - 8 = +22
      ['u2', 2, 7, 1007],  // seatIndex 1 < 5 breaks tie deterministically; +15 - 8 = +7
      ['u3', 3, 2, 1002],  // +5 - 8 = -3 -> directional clamp +2
      ['u4', 4, -13, 987], // -5 - 8 = -13
      ['u5', 5, -23, 977], // -15 - 8 = -23
      ['u6', 6, -10, 0],   // opp avg 1000 -> +8 => -30 + 8 = -22, 0 LP floor -> -10
    ]);
    expect(getBaseLpDeltaForRank(1)).toBe(30);
    expect(() => getBaseLpDeltaForRank(0)).toThrow();
  });

  it('applies table-avg Elo adjustment (±8 brake) & directional clamp (+2 top3 / -2 bottom3)', () => {
    // 1,650 LP Royal player vs 1,400 LP avg AI table => Elo = round((1400 - 1650) / 25) = -10 -> clamped -8
    expect(calculateEloDelta(1650, 1400)).toBe(-8);
    expect(calculateEloDelta(1000, 1250)).toBe(8);
    expect(calculateEloDelta(1000, 1100)).toBe(4);

    // Royal 1st place: +30 - 8 = +22
    const royal1st = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 1,
      lpBefore: 1650,
      oppAvgLp: 1400,
    });
    expect(royal1st.eloDelta).toBe(-8);
    expect(royal1st.lpDelta).toBe(22);
    expect(royal1st.lpAfter).toBe(1672);

    // Royal 3rd place: +5 - 8 = -3 -> protected at minimum +2 LP!
    const royal3rd = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 3,
      lpBefore: 1650,
      oppAvgLp: 1400,
    });
    expect(royal3rd.baseDelta).toBe(5);
    expect(royal3rd.eloDelta).toBe(-8);
    expect(royal3rd.lpDelta).toBe(2);
    expect(royal3rd.lpAfter).toBe(1652);

    // Underdog 4th place: -5 + 8 = +3 -> clamped at maximum -2 LP!
    const underdog4th = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 4,
      lpBefore: 1000,
      oppAvgLp: 1250,
    });
    expect(underdog4th.baseDelta).toBe(-5);
    expect(underdog4th.eloDelta).toBe(8);
    expect(underdog4th.lpDelta).toBe(-2);
    expect(underdog4th.lpAfter).toBe(998);
  });

  it('activates Beginner 3-Game Shield (games 0, 1, 2) ONLY on LP loss while keeping positive gains', () => {
    // 1st ranked game (rankedGamesPlayed = 0), 5th place (-15) -> shielded to 0 LP!
    const beginnerLoss = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 5,
      lpBefore: 1000,
      oppAvgLp: 1000,
      rankedGamesPlayed: 0,
    });
    expect(beginnerLoss.shieldApplied).toBe(true);
    expect(beginnerLoss.adjustedDelta).toBe(-15);
    expect(beginnerLoss.lpDelta).toBe(0);
    expect(beginnerLoss.lpAfter).toBe(1000);
    expect(beginnerLoss.floorProtected).toBe(false);

    // 3rd ranked game (rankedGamesPlayed = 2), 2nd place (+15) -> gains full +15 LP, shield not triggered
    const beginnerWin = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 2,
      lpBefore: 1000,
      oppAvgLp: 1000,
      rankedGamesPlayed: 2,
    });
    expect(beginnerWin.shieldApplied).toBe(false);
    expect(beginnerWin.lpDelta).toBe(15);
    expect(beginnerWin.lpAfter).toBe(1015);

    // 4th ranked game (rankedGamesPlayed = 3), 5th place (-15) -> shield expired, full -15 LP deducted
    const veteranLoss = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 5,
      lpBefore: 1000,
      oppAvgLp: 1000,
      rankedGamesPlayed: 3,
    });
    expect(veteranLoss.shieldApplied).toBe(false);
    expect(veteranLoss.lpDelta).toBe(-15);
    expect(veteranLoss.lpAfter).toBe(985);
  });

  it('computes expected forfeit rank, spectator status & forfeit LP toast accurately (Step 3-8)', () => {
    const seats = [
      { is_eliminated: false, is_forfeited: false, finish_rank: null, chips: 1800, total_hand_bet: 0, is_all_in: false },
      { is_eliminated: false, is_forfeited: false, finish_rank: null, chips: 0, total_hand_bet: 400, is_all_in: true }, // all-in mid-hand -> still alive!
      { is_eliminated: false, is_forfeited: false, finish_rank: null, chips: 900, total_hand_bet: 20, is_all_in: false },
      { is_eliminated: false, is_forfeited: false, finish_rank: null, chips: 1100, total_hand_bet: 20, is_all_in: false },
      { is_eliminated: true, is_forfeited: true, finish_rank: 5, chips: 0, total_hand_bet: 0, is_all_in: false },
      { is_eliminated: true, is_forfeited: false, finish_rank: 6, chips: 0, total_hand_bet: 0, is_all_in: false },
    ];

    // 4 alive (3 with chips + 1 all-in mid-hand), 2 eliminated/forfeited -> expected rank = 4
    expect(computeExpectedForfeitRank(seats)).toBe(4);
    expect(isPlayerSpectatingEliminated(seats[0])).toBe(false);
    expect(isPlayerSpectatingEliminated(seats[1])).toBe(false);
    expect(isPlayerSpectatingEliminated(seats[4])).toBe(true);
    expect(isPlayerSpectatingEliminated(seats[5])).toBe(true);

    // Zero-chip non-all-in player with no bet is treated as eliminated spectator
    expect(
      isPlayerSpectatingEliminated({
        is_eliminated: false,
        is_forfeited: false,
        finish_rank: null,
        chips: 0,
        total_hand_bet: 0,
        is_all_in: false,
      }),
    ).toBe(true);

    expect(
      formatForfeitResultToast({
        forfeited: true,
        already_settled: false,
        room_id: 'r1',
        room_finished: true,
        final_rank: 5,
        lp_before: 1000,
        lp_base_delta: -15,
        lp_elo_delta: 0,
        lp_shield_applied: false,
        lp_delta: -15,
        lp_after: 985,
      }),
    ).toBe('기권 처리 완료 (5위 확정) · -15 LP 반영 · 현재 985 LP');

    expect(
      formatForfeitResultToast({
        forfeited: true,
        already_settled: false,
        room_id: 'r1',
        room_finished: false,
        final_rank: 6,
        lp_before: 1000,
        lp_base_delta: -30,
        lp_elo_delta: 0,
        lp_shield_applied: true,
        lp_delta: 0,
        lp_after: 1000,
      }),
    ).toBe('기권 처리 완료 (6위 확정) · 초심자 보호막으로 LP 방어 (0 LP · 현재 1,000 LP)');
  });
});
