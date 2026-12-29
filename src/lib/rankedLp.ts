import type { GameMode } from '../types/game';

/**
 * 6인 고정 공개 랭크전 2/2/2 미세차등 제로섬 LP 테이블
 * (1등 +30, 2등 +15, 3등 +5, 4등 -5, 5등 -15, 6등 -30 -> 합계 0)
 */
export const RANKED_SIX_MAX_LP_DELTAS = [30, 15, 5, -5, -15, -30] as const;

export interface RankedLpPlayerInput {
  userId: string;
  finishRank: number | null;
  chips: number;
  handStartChips: number;
  seatIndex: number;
  lpBefore: number;
}

export interface RankedLpPlayerOutcome {
  userId: string;
  resolvedRank: number;
  lpBefore: number;
  baseDelta: number;
  lpDelta: number;
  lpAfter: number;
  floorProtected: boolean;
  isFirstPlace: boolean;
  isTop3: boolean;
}

export interface RankedRoomLpInput {
  isRanked: boolean;
  gameMode: GameMode;
  players: readonly RankedLpPlayerInput[];
}

export interface RankedRoomLpResult {
  applied: boolean;
  outcomes: RankedLpPlayerOutcome[];
}

/**
 * Returns the raw 2/2/2 base LP delta for a 1-indexed rank (1..6).
 */
export function getBaseLpDeltaForRank(rank: number): number {
  if (!Number.isInteger(rank) || rank < 1) {
    throw new Error(`Invalid rank for LP calculation: ${rank}`);
  }
  const idx = Math.min(rank, RANKED_SIX_MAX_LP_DELTAS.length) - 1;
  return RANKED_SIX_MAX_LP_DELTAS[idx];
}

/**
 * Calculates single-player LP change with strict 0 LP floor protection.
 * Friendly rooms (`isRanked = false`) and offline rooms (`gameMode = 'offline'`)
 * NEVER alter LP (`applied = false`, `lpDelta = 0`).
 */
export function calculateSinglePlayerLpChange(params: {
  isRanked: boolean;
  gameMode: GameMode;
  rank: number;
  lpBefore: number;
}): {
  applied: boolean;
  lpBefore: number;
  baseDelta: number;
  lpDelta: number;
  lpAfter: number;
  floorProtected: boolean;
} {
  const safeLpBefore = Math.max(0, Math.floor(params.lpBefore));
  if (!params.isRanked || params.gameMode !== 'online') {
    return {
      applied: false,
      lpBefore: safeLpBefore,
      baseDelta: 0,
      lpDelta: 0,
      lpAfter: safeLpBefore,
      floorProtected: false,
    };
  }

  const baseDelta = getBaseLpDeltaForRank(params.rank);
  const rawAfter = safeLpBefore + baseDelta;
  const lpAfter = Math.max(0, rawAfter);
  const lpDelta = lpAfter - safeLpBefore;
  const floorProtected = rawAfter < 0;

  return {
    applied: true,
    lpBefore: safeLpBefore,
    baseDelta,
    lpDelta,
    lpAfter,
    floorProtected,
  };
}

/**
 * Pure mirror of the server-side `settle_ranked_room_lp` 6-player settlement contract:
 * - Skips friendly (`isRanked = false`) and offline (`gameMode = 'offline'`) rooms
 * - Guarantees deterministic unique 1..6 rankings even on simultaneous ties or missing ranks
 * - Enforces 0 LP floor protection and exact `lpDelta = lpAfter - lpBefore` accounting
 */
export function calculateSixMaxRoomLpSettlement(input: RankedRoomLpInput): RankedRoomLpResult {
  if (!input.isRanked || input.gameMode !== 'online') {
    return {
      applied: false,
      outcomes: [],
    };
  }

  const ordered = [...input.players].sort((a, b) => {
    const rankA = a.finishRank ?? Number.MAX_SAFE_INTEGER;
    const rankB = b.finishRank ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankA - rankB;
    if (b.chips !== a.chips) return b.chips - a.chips;
    if (b.handStartChips !== a.handStartChips) return b.handStartChips - a.handStartChips;
    return a.seatIndex - b.seatIndex;
  });

  const outcomes: RankedLpPlayerOutcome[] = ordered.map((p, index) => {
    const resolvedRank = index + 1;
    const change = calculateSinglePlayerLpChange({
      isRanked: input.isRanked,
      gameMode: input.gameMode,
      rank: resolvedRank,
      lpBefore: p.lpBefore,
    });

    return {
      userId: p.userId,
      resolvedRank,
      lpBefore: change.lpBefore,
      baseDelta: change.baseDelta,
      lpDelta: change.lpDelta,
      lpAfter: change.lpAfter,
      floorProtected: change.floorProtected,
      isFirstPlace: resolvedRank === 1,
      isTop3: resolvedRank <= 3,
    };
  });

  return {
    applied: true,
    outcomes,
  };
}

/**
 * Helper to detect whether a settled DB snapshot triggered the 0 LP floor protection
 * (e.g. player had 10 LP, finished 6th (-30 base), so landed at 0 LP with -10 actual delta).
 */
export function isLpFloorProtectedSnapshot(
  rank: number | null,
  lpBefore: number | null,
  lpAfter: number | null,
): boolean {
  if (rank === null || lpBefore === null || lpAfter === null) return false;
  if (lpAfter !== 0) return false;
  const baseDelta = getBaseLpDeltaForRank(Math.max(1, rank));
  return lpBefore + baseDelta < 0;
}
