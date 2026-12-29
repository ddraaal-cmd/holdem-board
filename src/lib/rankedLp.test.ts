import { describe, expect, it } from 'vitest';
import {
  RANKED_SIX_MAX_LP_DELTAS,
  calculateSinglePlayerLpChange,
  calculateSixMaxRoomLpSettlement,
  getBaseLpDeltaForRank,
  isLpFloorProtectedSnapshot,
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
      baseDelta: -30,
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
      baseDelta: -15,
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
        { userId: 'u1', finishRank: 1, chips: 6000, handStartChips: 3000, seatIndex: 4, lpBefore: 1200 },
        { userId: 'u3', finishRank: 2, chips: 0, handStartChips: 700, seatIndex: 5, lpBefore: 1100 },
        { userId: 'u2', finishRank: 2, chips: 0, handStartChips: 700, seatIndex: 1, lpBefore: 1050 },
        { userId: 'u4', finishRank: 4, chips: 0, handStartChips: 600, seatIndex: 2, lpBefore: 1000 },
        { userId: 'u5', finishRank: 5, chips: 0, handStartChips: 400, seatIndex: 3, lpBefore: 950 },
        { userId: 'u6', finishRank: null, chips: 0, handStartChips: 300, seatIndex: 0, lpBefore: 10 },
      ],
    });

    expect(result.outcomes.map((o) => [o.userId, o.resolvedRank, o.lpDelta, o.lpAfter])).toEqual([
      ['u1', 1, 30, 1230],
      ['u2', 2, 15, 1065], // seatIndex 1 < 5 breaks tie deterministically
      ['u3', 3, 5, 1105],
      ['u4', 4, -5, 995],
      ['u5', 5, -15, 935],
      ['u6', 6, -10, 0], // null rank placed 6th + 0 LP floor protection applied
    ]);
    expect(getBaseLpDeltaForRank(1)).toBe(30);
    expect(() => getBaseLpDeltaForRank(0)).toThrow();
  });
});
