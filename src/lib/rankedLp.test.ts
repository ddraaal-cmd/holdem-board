import { describe, expect, it } from 'vitest';
import {
  RANKED_LP_FLOOR,
  RANKED_SIX_MAX_LP_DELTAS,
  calculateEloDelta,
  calculateMedianLp,
  calculateSinglePlayerLpChange,
  calculateSixMaxRoomLpSettlement,
  computeExpectedForfeitRank,
  formatCooldownMMSS,
  formatForfeitResultToast,
  formatRankedLpDelta,
  getBaseLpDeltaForRank,
  isLpFloorProtectedSnapshot,
  isPlayerSpectatingEliminated,
  resolveRankedStandingsLpDisplay,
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

  it('enforces 800 LP floor protection and records exact actual delta (e.g. 810 LP at 6th -> 800 LP, delta -10)', () => {
    expect(RANKED_LP_FLOOR).toBe(800);

    const lowLp6th = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 6,
      lpBefore: 810,
      roomMedianLp: 810,
    });

    expect(lowLp6th).toEqual({
      applied: true,
      lpBefore: 810,
      tableAvgLp: 810,
      baseDelta: -30,
      eloDelta: 0,
      adjustedDelta: -30,
      shieldApplied: false,
      lpDelta: -10,
      lpAfter: 800,
      floorProtected: true,
    });
    expect(isLpFloorProtectedSnapshot(6, 810, 800)).toBe(true);

    const floorLp5th = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 5,
      lpBefore: 800,
      roomMedianLp: 800,
    });
    expect(floorLp5th).toEqual({
      applied: true,
      lpBefore: 800,
      tableAvgLp: 800,
      baseDelta: -15,
      eloDelta: 0,
      adjustedDelta: -15,
      shieldApplied: false,
      lpDelta: 0,
      lpAfter: 800,
      floorProtected: true,
    });
    expect(isLpFloorProtectedSnapshot(5, 800, 800)).toBe(true);

    // Exact landing on 800 without clipping (830 LP - 30 = 800) is NOT floor-clipped
    const exactFloor = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 6,
      lpBefore: 830,
      roomMedianLp: 830,
    });
    expect(exactFloor.lpAfter).toBe(800);
    expect(exactFloor.lpDelta).toBe(-30);
    expect(exactFloor.floorProtected).toBe(false);
    expect(isLpFloorProtectedSnapshot(6, 830, 800)).toBe(false);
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

  it('resolves duplicate or missing ranks deterministically & neutralizes Elo-bomb outliers via room median', () => {
    // 5 players at 1,000 LP + 1 Elo-bomb troll at 800 LP -> Median is STILL 1,000 LP (0 bomb damage to others!)
    const result = calculateSixMaxRoomLpSettlement({
      isRanked: true,
      gameMode: 'online',
      players: [
        { userId: 'u1', finishRank: 1, chips: 6000, handStartChips: 3000, seatIndex: 4, lpBefore: 1000 },
        { userId: 'u3', finishRank: 2, chips: 0, handStartChips: 700, seatIndex: 5, lpBefore: 1000 },
        { userId: 'u2', finishRank: 2, chips: 0, handStartChips: 700, seatIndex: 1, lpBefore: 1000 },
        { userId: 'u4', finishRank: 4, chips: 0, handStartChips: 600, seatIndex: 2, lpBefore: 1000 },
        { userId: 'u5', finishRank: 5, chips: 0, handStartChips: 400, seatIndex: 3, lpBefore: 1000 },
        { userId: 'u6', finishRank: null, chips: 0, handStartChips: 300, seatIndex: 0, lpBefore: 810 },
      ],
    });

    expect(result.outcomes.map((o) => [o.userId, o.resolvedRank, o.lpDelta, o.lpAfter])).toEqual([
      ['u1', 1, 30, 1030],  // Median = 1000 -> Elo 0, full +30 LP (completely immune to 810 LP troll!)
      ['u2', 2, 15, 1015],  // seatIndex 1 < 5 breaks tie deterministically
      ['u3', 3, 5, 1005],
      ['u4', 4, -5, 995],
      ['u5', 5, -15, 985],
      ['u6', 6, -10, 800],  // 810 vs median 1000 -> diff +190 -> Elo +8 -> -22 -> clipped at 800 LP floor (-10)
    ]);
    expect(getBaseLpDeltaForRank(1)).toBe(30);
    expect(() => getBaseLpDeltaForRank(0)).toThrow();
  });

  it('enforces all 4 Elo-bomb safeguards: median LP, ±250 diff clamp, 1st>=+15/2nd>=+2/max loss -35, and 800 floor', () => {
    // [A] Median immune to 1 troll + bot NULL/0 fallback to 1000
    expect(calculateMedianLp([800, 1400, 1400, 1400, 1400, 1400])).toBe(1400);
    expect(calculateMedianLp([null, 0, 1100, 1200, 1300, 1400])).toBe(1150);

    // [B] ±250 LP diff clamp before Elo scaling
    expect(calculateEloDelta(1650, 1400)).toBe(-8);
    expect(calculateEloDelta(2400, 800)).toBe(-8); // diff -1600 clamped to -250 -> -8
    expect(calculateEloDelta(800, 1800)).toBe(8);  // diff +1000 clamped to +250 -> +8
    expect(calculateEloDelta(1000, 1100)).toBe(4);

    // [C] Royal 1st place in lowest 800 LP median room: >= +15 LP guaranteed (+30 - 8 = +22)
    const royal1st = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 1,
      lpBefore: 1800,
      roomMedianLp: 800,
    });
    expect(royal1st.eloDelta).toBe(-8);
    expect(royal1st.lpDelta).toBe(22);
    expect(royal1st.lpDelta).toBeGreaterThanOrEqual(15);

    // [C] Royal 2nd place in lowest 800 LP median room: never penalized (>= +2 LP)
    const royal2nd = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 2,
      lpBefore: 1800,
      roomMedianLp: 800,
    });
    expect(royal2nd.lpDelta).toBe(7);
    expect(royal2nd.lpDelta).toBeGreaterThanOrEqual(2);

    // [C] Royal 3rd place: +5 - 8 = -3 -> protected at minimum +2 LP!
    const royal3rd = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 3,
      lpBefore: 1650,
      roomMedianLp: 1400,
    });
    expect(royal3rd.lpDelta).toBe(2);

    // [C] Max single-match loss capped strictly at -35 LP (6th -30 + Elo -8 = -38 -> capped -35!)
    const royal6th = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 6,
      lpBefore: 1650,
      roomMedianLp: 1400,
    });
    expect(royal6th.baseDelta).toBe(-30);
    expect(royal6th.eloDelta).toBe(-8);
    expect(royal6th.adjustedDelta).toBe(-35);
    expect(royal6th.lpDelta).toBe(-35);
    expect(royal6th.lpAfter).toBe(1615);

    // Underdog 4th place: -5 + 8 = +3 -> clamped at maximum -2 LP!
    const underdog4th = calculateSinglePlayerLpChange({
      isRanked: true,
      gameMode: 'online',
      rank: 4,
      lpBefore: 1000,
      roomMedianLp: 1250,
    });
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

    expect(formatCooldownMMSS(0)).toBe('00:00');
    expect(formatCooldownMMSS(299)).toBe('04:59');
    expect(formatCooldownMMSS(900)).toBe('15:00');
    expect(formatCooldownMMSS(3600)).toBe('60:00');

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
        applied_lp_delta: -15,
        new_lp: 985,
        hit_lp_floor: false,
        is_early_forfeit: false,
        early_forfeit_warning: false,
        early_forfeit_count_1h: 0,
        cooldown_until: null,
        cooldown_minutes: 0,
      }),
    ).toBe('기권 완료 (5위 확정) · -15 LP · 현재 985 LP');

    // 1st early forfeit in 1h: warning notice (no cooldown yet)
    expect(
      formatForfeitResultToast({
        forfeited: true,
        already_settled: false,
        room_id: 'r2',
        room_finished: true,
        final_rank: 6,
        lp_before: 810,
        lp_base_delta: -30,
        lp_elo_delta: 0,
        lp_shield_applied: false,
        lp_delta: -10,
        lp_after: 800,
        applied_lp_delta: -10,
        new_lp: 800,
        hit_lp_floor: true,
        is_early_forfeit: true,
        early_forfeit_warning: true,
        early_forfeit_count_1h: 1,
        cooldown_until: null,
        cooldown_minutes: 0,
      }),
    ).toContain('800 LP 바닥 보호');

    // 2nd early forfeit in 1h: 5-minute cooldown notice
    expect(
      formatForfeitResultToast({
        forfeited: true,
        already_settled: false,
        room_id: 'r3',
        room_finished: false,
        final_rank: 6,
        lp_before: 1000,
        lp_base_delta: -30,
        lp_elo_delta: 0,
        lp_shield_applied: true,
        lp_delta: 0,
        lp_after: 1000,
        applied_lp_delta: 0,
        new_lp: 1000,
        hit_lp_floor: false,
        is_early_forfeit: true,
        early_forfeit_warning: false,
        early_forfeit_count_1h: 2,
        cooldown_until: '2026-12-30T15:05:00Z',
        cooldown_minutes: 5,
      }),
    ).toBe(
      '기권 완료 (6위 확정) · 초심자 보호막 발동 (0 LP · 현재 1,000 LP) · 반복 조기 기권으로 5분간 공식 랭크전이 제한됩니다.',
    );
  });

  it('hides other players total LP and shows unified delta-only format for other humans and AI (Step 4-8)', () => {
    expect(formatRankedLpDelta(24)).toBe('+24 LP');
    expect(formatRankedLpDelta(-18)).toBe('-18 LP');
    expect(formatRankedLpDelta(0)).toBe('0 LP');

    // My row (Me): keeps BOTH total LP and match delta
    expect(
      resolveRankedStandingsLpDisplay({
        isMe: true,
        lpDelta: 24,
        lpAfter: 1030,
        lpShieldApplied: false,
      }),
    ).toEqual({
      deltaLabel: '+24 LP',
      deltaTone: 'positive',
      showShieldBadge: false,
      totalLpLabel: '1,030 LP',
    });

    // My row with Beginner Shield: keeps shield label + total LP
    expect(
      resolveRankedStandingsLpDisplay({
        isMe: true,
        lpDelta: 0,
        lpAfter: 1000,
        lpShieldApplied: true,
      }),
    ).toEqual({
      deltaLabel: '0 LP · 보호막',
      deltaTone: 'shield',
      showShieldBadge: true,
      totalLpLabel: '1,000 LP',
    });

    // My row with 0 LP (800 LP floor, no shield): neutral tone + total LP
    expect(
      resolveRankedStandingsLpDisplay({
        isMe: true,
        lpDelta: 0,
        lpAfter: 800,
        lpShieldApplied: false,
      }),
    ).toEqual({
      deltaLabel: '0 LP',
      deltaTone: 'neutral',
      showShieldBadge: false,
      totalLpLabel: '800 LP',
    });

    // Other human player (gain / loss / shielded 0 LP): NEVER exposes total LP or shield distinction
    const otherHumanGain = resolveRankedStandingsLpDisplay({
      isMe: false,
      lpDelta: 24,
      lpAfter: 1030,
      lpShieldApplied: false,
    });
    const aiBotGain = resolveRankedStandingsLpDisplay({
      isMe: false,
      lpDelta: 24,
      lpAfter: 1185,
      lpShieldApplied: false,
    });
    expect(otherHumanGain).toEqual({
      deltaLabel: '+24 LP',
      deltaTone: 'positive',
      showShieldBadge: false,
      totalLpLabel: null,
    });
    expect(aiBotGain).toEqual(otherHumanGain);

    expect(
      resolveRankedStandingsLpDisplay({
        isMe: false,
        lpDelta: -18,
        lpAfter: 988,
        lpShieldApplied: false,
      }),
    ).toEqual({
      deltaLabel: '-18 LP',
      deltaTone: 'negative',
      showShieldBadge: false,
      totalLpLabel: null,
    });

    expect(
      resolveRankedStandingsLpDisplay({
        isMe: false,
        lpDelta: 0,
        lpAfter: 1000,
        lpShieldApplied: true,
      }),
    ).toEqual({
      deltaLabel: '0 LP',
      deltaTone: 'neutral',
      showShieldBadge: false,
      totalLpLabel: null,
    });
  });
});
