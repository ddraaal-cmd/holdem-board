import type { ForfeitRankedMatchResult, GameMode, Player } from '../types/game';

/**
 * 6인 고정 공개 랭크전 2/2/2 미세차등 제로섬 LP 테이블
 * (1등 +30, 2등 +15, 3등 +5, 4등 -5, 5등 -15, 6등 -30 -> 합계 0)
 */
export const RANKED_SIX_MAX_LP_DELTAS = [30, 15, 5, -5, -15, -30] as const;

export const RANKED_ELO_DELTA_MIN = -8;
export const RANKED_ELO_DELTA_MAX = 8;
export const RANKED_BEGINNER_SHIELD_MAX_GAMES = 3;

export interface RankedLpPlayerInput {
  userId: string;
  finishRank: number | null;
  chips: number;
  handStartChips: number;
  seatIndex: number;
  lpBefore: number;
  isBot?: boolean;
  /** Pre-match completed official ranked games (0, 1, 2 -> Beginner Shield active) */
  rankedGamesPlayed?: number;
}

export interface RankedLpPlayerOutcome {
  userId: string;
  isBot: boolean;
  resolvedRank: number;
  lpBefore: number;
  tableAvgLp: number;
  baseDelta: number;
  eloDelta: number;
  adjustedDelta: number;
  shieldApplied: boolean;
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
 * Computes Elo table-average LP adjustment clamped strictly to [-8, +8]:
 * `eloDelta = clamp(-8, 8, Math.round((oppAvgLp - myLp) / 25))`
 */
export function calculateEloDelta(myLp: number, oppAvgLp: number): number {
  const raw = Math.round((oppAvgLp - myLp) / 25);
  return Math.max(RANKED_ELO_DELTA_MIN, Math.min(RANKED_ELO_DELTA_MAX, raw));
}

/**
 * Calculates single-player LP change with:
 * - Table-average Elo adjustment (`[-8, +8]`)
 * - Directional protection clamp (Top 3 >= +2 LP, Bottom 3 <= -2 LP)
 * - Beginner 3-Game Shield (`rankedGamesPlayed < 3` blocks negative LP delta -> 0 LP)
 * - 0 LP floor protection
 * Friendly rooms (`isRanked = false`) and offline rooms (`gameMode = 'offline'`)
 * NEVER alter LP (`applied = false`, `lpDelta = 0`).
 */
export function calculateSinglePlayerLpChange(params: {
  isRanked: boolean;
  gameMode: GameMode;
  rank: number;
  lpBefore: number;
  oppAvgLp?: number;
  rankedGamesPlayed?: number;
}): {
  applied: boolean;
  lpBefore: number;
  tableAvgLp: number;
  baseDelta: number;
  eloDelta: number;
  adjustedDelta: number;
  shieldApplied: boolean;
  lpDelta: number;
  lpAfter: number;
  floorProtected: boolean;
} {
  const safeLpBefore = Math.max(0, Math.floor(params.lpBefore));
  const safeOppAvgLp =
    typeof params.oppAvgLp === 'number' && Number.isFinite(params.oppAvgLp)
      ? params.oppAvgLp
      : safeLpBefore;
  const tableAvgLp = Math.round(safeOppAvgLp);

  if (!params.isRanked || params.gameMode !== 'online') {
    return {
      applied: false,
      lpBefore: safeLpBefore,
      tableAvgLp,
      baseDelta: 0,
      eloDelta: 0,
      adjustedDelta: 0,
      shieldApplied: false,
      lpDelta: 0,
      lpAfter: safeLpBefore,
      floorProtected: false,
    };
  }

  const baseDelta = getBaseLpDeltaForRank(params.rank);
  const eloDelta = calculateEloDelta(safeLpBefore, safeOppAvgLp);
  const adjustedDelta =
    params.rank <= 3
      ? Math.max(2, baseDelta + eloDelta)
      : Math.min(-2, baseDelta + eloDelta);

  const preGames =
    typeof params.rankedGamesPlayed === 'number' && params.rankedGamesPlayed >= 0
      ? Math.floor(params.rankedGamesPlayed)
      : RANKED_BEGINNER_SHIELD_MAX_GAMES;

  const shieldApplied = preGames < RANKED_BEGINNER_SHIELD_MAX_GAMES && adjustedDelta < 0;
  const finalDelta = shieldApplied ? 0 : adjustedDelta;

  const rawAfter = safeLpBefore + finalDelta;
  const lpAfter = Math.max(0, rawAfter);
  const lpDelta = lpAfter - safeLpBefore;
  const floorProtected = !shieldApplied && rawAfter < 0;

  return {
    applied: true,
    lpBefore: safeLpBefore,
    tableAvgLp,
    baseDelta,
    eloDelta,
    adjustedDelta,
    shieldApplied,
    lpDelta,
    lpAfter,
    floorProtected,
  };
}

/**
 * Pure mirror of the server-side `settle_ranked_room_lp` 6-player settlement contract:
 * - Skips friendly (`isRanked = false`) and offline (`gameMode = 'offline'`) rooms
 * - Snapshots pre-match LP of all 6 seats (humans + ranked bots) to compute exact `oppAvgLp`
 * - Guarantees deterministic unique 1..6 rankings even on simultaneous ties or missing ranks
 * - Enforces Elo adjustment, directional ±2 clamp, Beginner 3-Game Shield (humans only),
 *   and 0 LP floor protection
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

  const totalLpSum = ordered.reduce((sum, p) => sum + Math.max(0, Math.floor(p.lpBefore)), 0);
  const totalCount = ordered.length;

  const outcomes: RankedLpPlayerOutcome[] = ordered.map((p, index) => {
    const resolvedRank = index + 1;
    const myLp = Math.max(0, Math.floor(p.lpBefore));
    const oppAvgLp = totalCount > 1 ? (totalLpSum - myLp) / (totalCount - 1) : myLp;
    const isBot = Boolean(p.isBot);

    const change = calculateSinglePlayerLpChange({
      isRanked: input.isRanked,
      gameMode: input.gameMode,
      rank: resolvedRank,
      lpBefore: myLp,
      oppAvgLp,
      rankedGamesPlayed: isBot ? RANKED_BEGINNER_SHIELD_MAX_GAMES : p.rankedGamesPlayed,
    });

    return {
      userId: p.userId,
      isBot,
      resolvedRank,
      lpBefore: change.lpBefore,
      tableAvgLp: change.tableAvgLp,
      baseDelta: change.baseDelta,
      eloDelta: change.eloDelta,
      adjustedDelta: change.adjustedDelta,
      shieldApplied: change.shieldApplied,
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
 * (excluding Beginner Shield 0 LP protections).
 */
export function isLpFloorProtectedSnapshot(
  rank: number | null,
  lpBefore: number | null,
  lpAfter: number | null,
  eloDelta: number | null = 0,
  shieldApplied = false,
): boolean {
  if (shieldApplied) return false;
  if (rank === null || lpBefore === null || lpAfter === null) return false;
  if (lpAfter !== 0) return false;
  const baseDelta = getBaseLpDeltaForRank(Math.max(1, rank));
  const safeElo = typeof eloDelta === 'number' ? eloDelta : 0;
  const adjustedDelta =
    rank <= 3 ? Math.max(2, baseDelta + safeElo) : Math.min(-2, baseDelta + safeElo);
  return lpBefore + adjustedDelta < 0;
}

/**
 * Returns true when a player is already naturally busted or forfeited (spectator state)
 * and can freely exit to the lobby without triggering a ranked forfeit penalty.
 */
export function isPlayerSpectatingEliminated(
  player: Pick<Player, 'is_eliminated' | 'is_forfeited' | 'finish_rank' | 'chips' | 'total_hand_bet' | 'is_all_in'> | null | undefined,
): boolean {
  if (!player) return false;
  if (player.is_eliminated || player.is_forfeited || player.finish_rank !== null) {
    return true;
  }
  return player.chips <= 0 && player.total_hand_bet <= 0 && !player.is_all_in;
}

/**
 * Computes current expected forfeit rank (= total currently alive humans + AI bots).
 * Example: 5 alive players -> forfeiting right now locks 5th place.
 */
export function computeExpectedForfeitRank(
  players: readonly Pick<
    Player,
    'is_eliminated' | 'is_forfeited' | 'finish_rank' | 'chips' | 'total_hand_bet' | 'is_all_in'
  >[],
): number {
  const aliveCount = players.filter((p) => !isPlayerSpectatingEliminated(p)).length;
  return Math.max(1, aliveCount);
}

/**
 * Formats the post-forfeit LP settlement toast message cleanly for table & lobby flows.
 */
export function formatForfeitResultToast(res: ForfeitRankedMatchResult): string {
  const rankLabel = res.final_rank !== null ? `${res.final_rank}위 확정` : '기권 확정';
  const afterLabel = res.lp_after !== null ? ` · 현재 ${res.lp_after.toLocaleString()} LP` : '';

  if (res.lp_shield_applied) {
    return `기권 처리 완료 (${rankLabel}) · 초심자 보호막으로 LP 방어 (0 LP${afterLabel})`;
  }

  if (typeof res.lp_delta === 'number') {
    const signed = res.lp_delta > 0 ? `+${res.lp_delta}` : `${res.lp_delta}`;
    return `기권 처리 완료 (${rankLabel}) · ${signed} LP 반영${afterLabel}`;
  }

  return `기권 처리 완료 (${rankLabel})${afterLabel}`;
}
