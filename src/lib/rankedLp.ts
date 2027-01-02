import type { ForfeitRankedMatchResult, GameMode, Player } from '../types/game';

/**
 * 6인 고정 공개 랭크전 2/2/2 미세차등 제로섬 LP 테이블
 * (1등 +30, 2등 +15, 3등 +5, 4등 -5, 5등 -15, 6등 -30 -> 합계 0)
 */
export const RANKED_SIX_MAX_LP_DELTAS = [30, 15, 5, -5, -15, -30] as const;

export const RANKED_ELO_DELTA_MIN = -8;
export const RANKED_ELO_DELTA_MAX = 8;
export const RANKED_LP_DIFF_CLAMP = 250;
export const RANKED_FIRST_PLACE_MIN_GAIN = 15;
export const RANKED_SECOND_PLACE_MIN_GAIN = 2;
export const RANKED_THIRD_PLACE_MIN_GAIN = 2;
export const RANKED_MAX_SINGLE_LOSS = -35;
export const RANKED_LP_FLOOR = 800;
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
 * Computes exact median LP matching PostgreSQL `percentile_cont(0.5) WITHIN GROUP (ORDER BY lp)`.
 * Safely normalizes null/0/sub-floor values to at least `RANKED_LP_FLOOR` (defaulting 0/invalid to 1000).
 */
export function calculateMedianLp(lps: readonly (number | null | undefined)[]): number {
  if (lps.length === 0) return 1000;
  const normalized = lps
    .map((v) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 1000;
      return Math.max(RANKED_LP_FLOOR, Math.floor(v));
    })
    .sort((a, b) => a - b);

  const mid = Math.floor(normalized.length / 2);
  if (normalized.length % 2 === 1) {
    return normalized[mid];
  }
  return (normalized[mid - 1] + normalized[mid]) / 2;
}

/**
 * Computes Elo room-median LP adjustment with ±250 LP diff clamping:
 * `clampedDiff = clamp(-250, 250, roomMedianLp - myLp)`
 * `eloDelta = clamp(-8, 8, Math.round(clampedDiff / 25))`
 */
export function calculateEloDelta(myLp: number, roomMedianLp: number): number {
  const clampedDiff = Math.max(
    -RANKED_LP_DIFF_CLAMP,
    Math.min(RANKED_LP_DIFF_CLAMP, roomMedianLp - myLp),
  );
  const raw = Math.round(clampedDiff / 25);
  return Math.max(RANKED_ELO_DELTA_MIN, Math.min(RANKED_ELO_DELTA_MAX, raw));
}

/**
 * Calculates single-player LP change mirroring unified server `private.compute_ranked_lp_outcome`:
 * - [A] Room reference LP = Median across all 6 seats (`roomMedianLp`)
 * - [B] LP diff clamped to [-250, +250] before Elo calculation
 * - [C] 1st >= +15 LP, 2nd >= +2 LP (> +1), 3rd >= +2 LP, 4th..6th clamped to [-35, -2]
 * - [D] Hard LP Floor fixed at 800 LP (`Math.max(800, rawAfter)`)
 * - Beginner 3-Game Shield (`rankedGamesPlayed < 3` blocks negative LP delta -> 0 LP)
 * Friendly rooms (`isRanked = false`) and offline rooms (`gameMode = 'offline'`)
 * NEVER alter LP (`applied = false`, `lpDelta = 0`).
 */
export function calculateSinglePlayerLpChange(params: {
  isRanked: boolean;
  gameMode: GameMode;
  rank: number;
  lpBefore: number;
  /** Room median LP (preferred); `oppAvgLp` kept as backwards-compatible alias */
  roomMedianLp?: number;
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
  const safeLpBefore = Math.max(RANKED_LP_FLOOR, Math.floor(params.lpBefore));
  const rawRef =
    typeof params.roomMedianLp === 'number' && Number.isFinite(params.roomMedianLp)
      ? params.roomMedianLp
      : typeof params.oppAvgLp === 'number' && Number.isFinite(params.oppAvgLp)
        ? params.oppAvgLp
        : safeLpBefore;
  const safeRoomMedianLp = Math.max(RANKED_LP_FLOOR, rawRef);
  const tableAvgLp = Math.round(safeRoomMedianLp);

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
  const eloDelta = calculateEloDelta(safeLpBefore, safeRoomMedianLp);
  const rawDelta = baseDelta + eloDelta;

  let adjustedDelta: number;
  if (params.rank === 1) {
    adjustedDelta = Math.max(RANKED_FIRST_PLACE_MIN_GAIN, rawDelta);
  } else if (params.rank === 2) {
    adjustedDelta = Math.max(RANKED_SECOND_PLACE_MIN_GAIN, rawDelta);
  } else if (params.rank === 3) {
    adjustedDelta = Math.max(RANKED_THIRD_PLACE_MIN_GAIN, rawDelta);
  } else {
    adjustedDelta = Math.max(RANKED_MAX_SINGLE_LOSS, Math.min(-2, rawDelta));
  }

  const preGames =
    typeof params.rankedGamesPlayed === 'number' && params.rankedGamesPlayed >= 0
      ? Math.floor(params.rankedGamesPlayed)
      : RANKED_BEGINNER_SHIELD_MAX_GAMES;

  const shieldApplied = preGames < RANKED_BEGINNER_SHIELD_MAX_GAMES && adjustedDelta < 0;
  const finalDelta = shieldApplied ? 0 : adjustedDelta;

  const rawAfter = safeLpBefore + finalDelta;
  const lpAfter = Math.max(RANKED_LP_FLOOR, rawAfter);
  const lpDelta = lpAfter - safeLpBefore;
  const floorProtected = !shieldApplied && rawAfter < RANKED_LP_FLOOR;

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
 * - Snapshots pre-match LP of all 6 seats (humans + ranked bots) to compute exact room median LP
 * - Guarantees deterministic unique 1..6 rankings even on simultaneous ties or missing ranks
 * - Enforces ±250 diff clamp, 1st>=+15 / 2nd>=+2 / max loss -35, Beginner 3-Game Shield,
 *   and 800 LP hard floor protection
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

  const roomMedianLp = calculateMedianLp(ordered.map((p) => p.lpBefore));

  const outcomes: RankedLpPlayerOutcome[] = ordered.map((p, index) => {
    const resolvedRank = index + 1;
    const myLp = Math.max(RANKED_LP_FLOOR, Math.floor(p.lpBefore > 0 ? p.lpBefore : 1000));
    const isBot = Boolean(p.isBot);

    const change = calculateSinglePlayerLpChange({
      isRanked: input.isRanked,
      gameMode: input.gameMode,
      rank: resolvedRank,
      lpBefore: myLp,
      roomMedianLp,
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
 * Helper to detect whether a settled DB snapshot triggered the 800 LP floor protection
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
  if (lpAfter !== RANKED_LP_FLOOR) return false;
  const baseDelta = getBaseLpDeltaForRank(Math.max(1, rank));
  const safeElo = typeof eloDelta === 'number' ? eloDelta : 0;
  const rawDelta = baseDelta + safeElo;
  let adjustedDelta: number;
  if (rank === 1) {
    adjustedDelta = Math.max(RANKED_FIRST_PLACE_MIN_GAIN, rawDelta);
  } else if (rank === 2) {
    adjustedDelta = Math.max(RANKED_SECOND_PLACE_MIN_GAIN, rawDelta);
  } else if (rank === 3) {
    adjustedDelta = Math.max(RANKED_THIRD_PLACE_MIN_GAIN, rawDelta);
  } else {
    adjustedDelta = Math.max(RANKED_MAX_SINGLE_LOSS, Math.min(-2, rawDelta));
  }
  return lpBefore + adjustedDelta < RANKED_LP_FLOOR;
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
 * Formats remaining cooldown seconds into `MM:SS` (e.g., 299 -> `"04:59"`, 3600 -> `"60:00"`).
 */
export function formatCooldownMMSS(remainingSeconds: number): string {
  const safe = Math.max(0, Math.ceil(remainingSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Formats the post-forfeit LP settlement & early-forfeit cooldown toast message cleanly.
 */
export function formatForfeitResultToast(res: ForfeitRankedMatchResult): string {
  const rankLabel = res.final_rank !== null ? `${res.final_rank}위 확정` : '기권 확정';
  const lpAfter = res.new_lp ?? res.lp_after;
  const lpDelta = res.applied_lp_delta ?? res.lp_delta;
  const afterLabel = lpAfter !== null ? ` · 현재 ${lpAfter.toLocaleString()} LP` : '';

  let baseText: string;
  if (res.lp_shield_applied) {
    baseText = `기권 완료 (${rankLabel}) · 초심자 보호막 발동 (0 LP${afterLabel})`;
  } else if (typeof lpDelta === 'number') {
    const signed = lpDelta > 0 ? `+${lpDelta}` : `${lpDelta}`;
    const floorTag = res.hit_lp_floor ? ` (${RANKED_LP_FLOOR} LP 바닥 보호)` : '';
    baseText = `기권 완료 (${rankLabel}) · ${signed} LP${floorTag}${afterLabel}`;
  } else {
    baseText = `기권 완료 (${rankLabel})${afterLabel}`;
  }

  if (res.cooldown_until && res.cooldown_minutes > 0) {
    return `${baseText} · 반복 조기 기권으로 ${res.cooldown_minutes}분간 공식 랭크전이 제한됩니다.`;
  }

  if (res.early_forfeit_warning) {
    return `${baseText} · 조기 기권 주의: 짧은 시간 내 추가 조기 기권 시 랭크전 이용이 일시 제한됩니다.`;
  }

  return baseText;
}

export type RankedStandingsLpTone = 'positive' | 'negative' | 'neutral' | 'shield';

export interface RankedStandingsLpDisplay {
  /** Signed LP delta text: `+24 LP`, `-18 LP`, `0 LP` (or `0 LP · 보호막` for my own shielded row) */
  deltaLabel: string;
  /** Semantic tone for badge styling */
  deltaTone: RankedStandingsLpTone;
  /** True strictly for my own row when Beginner Shield activated */
  showShieldBadge: boolean;
  /** Total post-match LP text (`1,030 LP`) — strictly shown ONLY on my own row, ALWAYS null for other humans & AI */
  totalLpLabel: string | null;
}

/**
 * Formats an official ranked LP delta consistently across humans and AI:
 * `+24 LP`, `-18 LP`, or `0 LP`.
 */
export function formatRankedLpDelta(delta: number): string {
  const safe = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  if (safe > 0) return `+${safe} LP`;
  if (safe < 0) return `${safe} LP`;
  return '0 LP';
}

/**
 * Resolves right-column LP display in the Official Ranked result standings:
 * - My row (`isMe = true`): displays BOTH total LP (`lpAfter`) and match delta (preserving Beginner Shield label).
 * - Other players (`isMe = false`, humans & AI alike): hides total LP (`totalLpLabel = null`) and renders ONLY
 *   the identical match LP delta format (`+24 LP`, `-18 LP`, `0 LP`).
 */
export function resolveRankedStandingsLpDisplay(params: {
  isMe: boolean;
  lpDelta: number;
  lpAfter: number | null;
  lpShieldApplied?: boolean | null;
}): RankedStandingsLpDisplay {
  const safeDelta = Number.isFinite(params.lpDelta) ? Math.trunc(params.lpDelta) : 0;
  const showShieldBadge = params.isMe && Boolean(params.lpShieldApplied);
  const deltaLabel = showShieldBadge ? '0 LP · 보호막' : formatRankedLpDelta(safeDelta);
  const deltaTone: RankedStandingsLpTone = showShieldBadge
    ? 'shield'
    : safeDelta > 0
      ? 'positive'
      : safeDelta < 0
        ? 'negative'
        : 'neutral';
  const totalLpLabel =
    params.isMe && typeof params.lpAfter === 'number' && Number.isFinite(params.lpAfter)
      ? `${Math.trunc(params.lpAfter).toLocaleString()} LP`
      : null;

  return {
    deltaLabel,
    deltaTone,
    showShieldBadge,
    totalLpLabel,
  };
}
